import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
  DefaultPackageManager,
  DefaultResourceLoader,
  type ExtensionFactory,
  type SettingsManager,
} from "@earendil-works/pi-coding-agent";

/**
 * The extensions of an in-process subagent: the ones Pi would load in its folder, in the same
 * order, with this extension's subagent variant in the place of the installed one.
 */

const PACKAGE_NAME = "@earendil-works/pi-claude-code";
const OWN = "claude-code";
const BUILTIN = "builtin:";
const BUILTIN_FACTORIES: Record<string, () => ExtensionFactory> = {
  codemode: createCodemodeExtension,
  "tool-search": createToolSearchExtension,
  mcp: createMcpExtension,
};

type LoaderOptions = ConstructorParameters<typeof DefaultResourceLoader>[0];
type Folders = { cwd: string; agentDir: string; settingsManager: SettingsManager };

/** Whether an extension file is this extension, in this copy or another. */
function isOwnExtension(path: string): boolean {
  for (let folder = dirname(path); ; folder = dirname(folder)) {
    const manifest = join(folder, "package.json");
    if (existsSync(manifest)) {
      try {
        return (JSON.parse(readFileSync(manifest, "utf8")) as { name?: string }).name === PACKAGE_NAME;
      } catch {
        return false;
      }
    }
    if (dirname(folder) === folder) return false;
  }
}

/**
 * Enabled extensions in Pi's load order: file paths, `builtin:<name>`, and `OWN` for this one.
 * A project's own are among them only when `settingsManager` trusts it.
 */
export async function subagentExtensionOrder(folders: Folders): Promise<string[]> {
  const packages = new DefaultPackageManager({ ...folders, builtinExtensions: Object.keys(BUILTIN_FACTORIES) });
  const { extensions } = await packages.resolve();
  const order = extensions
    .filter((extension) => extension.enabled)
    .map(({ path }) => (!path.startsWith(BUILTIN) && isOwnExtension(path) ? OWN : path));
  // Given with `pi -e`, it isn't in the settings. Pi loads those first.
  return order.includes(OWN) ? [...new Set(order)] : [OWN, ...order];
}

/** What makes a resource loader load the extensions of `order`. */
export function subagentExtensionOptions(order: readonly string[], own: ExtensionFactory, options: { mcp: boolean }): Partial<LoaderOptions> {
  const builtins = order.flatMap((entry) => {
    const name = entry.startsWith(BUILTIN) ? entry.slice(BUILTIN.length) : "";
    const factory = name === "mcp" && !options.mcp ? undefined : BUILTIN_FACTORIES[name];
    return factory ? [{ name, factory: factory(), replaceable: true }] : [];
  });
  // Extensions add their sections to the system prompt in load order, and the prompt cache only
  // matches the main conversation's when that order is the same. Pi loads inline ones last.
  const place = (path: string) => order.indexOf(path.replace(/^<inline:(.*)>$/u, (_match, name: string) => (name === OWN ? OWN : BUILTIN + name)));
  return {
    noExtensions: true,
    disabledBuiltinExtensions: Object.keys(BUILTIN_FACTORIES),
    additionalExtensionPaths: order.filter((entry) => entry !== OWN && !entry.startsWith(BUILTIN)),
    extensionFactories: [{ name: OWN, factory: own }, ...builtins],
    extensionsOverride: (result) => ({ ...result, extensions: [...result.extensions].sort((left, right) => place(left.path) - place(right.path)) }),
  };
}

let loading: Promise<unknown> = Promise.resolve();

/**
 * Load a subagent's resources with extension modules of its own. Pi keeps loaded modules for the
 * next session in the same folder, which is fine for sessions that follow each other. A subagent
 * runs beside the main conversation: sharing them, its `session_shutdown` would clear what an
 * extension still holds for the conversation. A second `reload` of any loader drops the kept
 * modules, so that is done before and after, one subagent at a time.
 */
export function loadIsolated(loader: DefaultResourceLoader, folders: Folders): Promise<void> {
  const next = loading.then(async () => {
    const dropModules = new DefaultResourceLoader({ ...folders, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true });
    await dropModules.reload();
    await dropModules.reload();
    try {
      await loader.reload();
    } finally {
      await dropModules.reload();
    }
  });
  loading = next.catch(() => undefined);
  return next;
}
