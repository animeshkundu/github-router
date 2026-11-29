/**
 * `/add-dir` for the generated `local:gh-router-pi` extension: put directories
 * outside the working directory in scope for one session.
 *
 * Pi has no equivalent of Claude Code's `/add-dir`. This module generates the
 * command into the same always-on extension that owns plan mode and the
 * statusline footer, so every launch gets it with no flag and no package.
 *
 * The mechanism is deliberately narrow: the directories are a session entry
 * plus one system-prompt section. `read`/`write`/`edit`/`grep`/`find`/`ls`
 * already take absolute paths, so an added directory needs no argument
 * rewriting and no tool roster change. `@` completion and grep/find/ls roots
 * still start at the working directory; telling the model to name an absolute
 * path is cheaper and more honest than intercepting its tool calls.
 *
 * Every helper below rides `Function.prototype.toString()` into the generated
 * source, the same way `pi-plan-mode.ts` emits its pure helpers. Their bodies
 * therefore carry no module-scope references and no imports. Every host API
 * touch in the emitted section is guarded: a Pi that grew or dropped one
 * degrades to "the feature does nothing", never to a broken session.
 */

/** Session entry customType: one entry per real change, never per turn. */
export const ADD_DIR_ENTRY = "gh-router-add-dir"

/** System-prompt section name. Pi's name grammar: /^[a-z][a-z0-9_-]*$/. */
export const ADD_DIR_SECTION = "extra_directories"

/** Footer status key, namespaced so another extension cannot collide. */
export const ADD_DIR_STATUS_KEY = "gh-router-add-dir"

/**
 * Parse the raw argument string: first token `list`/`ls`, `remove`/`rm`, or
 * default `add`, everything after it is a path. Double quotes bind whitespace
 * into one path, which is the whole reason this is not `input.split(/\s+/)`.
 * A backslash is NOT an escape: on Windows it is a path separator, and eating
 * it would silently turn `C:\work\src` into `C:worksrc`.
 */
export function splitAddDirArgs(input: unknown): { action: "add" | "list" | "remove"; paths: Array<string> } {
  const text = typeof input === "string" ? input : input == null ? "" : String(input)
  const tokens: Array<string> = []
  let token = ""
  let quoted = false
  let started = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === '"') {
      quoted = !quoted
      started = true
      continue
    }
    if (!quoted && /\s/.test(ch)) {
      if (started) {
        tokens.push(token)
        token = ""
        started = false
      }
      continue
    }
    token += ch
    started = true
  }
  if (started) tokens.push(token)
  const head = tokens.length > 0 ? tokens[0].toLowerCase() : ""
  const action =
    head === "list" || head === "ls"
      ? "list"
      : head === "remove" || head === "rm"
        ? "remove"
        : "add"
  return { action, paths: action === "add" ? tokens : tokens.slice(1) }
}

/**
 * One absolute directory spelling. POSIX and Windows separators both become
 * `/`; a drive letter is preserved as the prefix, never dropped. `cwd` and
 * `home` are parameters (not imports, not module scope) because this body is
 * serialized: the emitted host supplies `ctx.cwd` and `os.homedir()`.
 *
 * `..` pops a segment and stops at the root, so `/../../etc` stays `/etc`
 * rather than escaping to `""`. Roots keep their separator (`/`, `C:/`) so a
 * prefix test never sees an empty string that would match everything.
 *
 * A UNC path keeps BOTH leading slashes. `\\server\share` and `//server/share`
 * are a network share, and `/server/share` is a rooted path on the current
 * drive: collapsing the pair does not tidy the spelling, it names a different
 * place (and one that usually does not exist, so the directory would be
 * refused as missing instead of added). Node's own `path.normalize` keeps the
 * pair for the same reason. Three or more leading slashes still collapse to
 * one, because only exactly two mean a share.
 */
export function normalizeAddedDir(raw: unknown, cwd: unknown, home: unknown): string {
  let input = typeof raw === "string" ? raw.trim() : ""
  if (!input) return ""
  // Detect the share BEFORE unifying separators: collapsing a run of
  // backslashes yields ONE slash, so `\\\\server\\share` would arrive as
  // `/server/share` and the share would be misread as a rooted local path.
  // Exactly two leading separators and a name after them is a share; three or
  // more is not (only two mean a network path), and a bare `//` is not either.
  const unc = /^[\\/]{2}[^\\/]/.test(input)
  if (unc) input = "//" + input.replace(/^[\\/]+/, "")
  input = input.replace(/\\+/g, "/")
  if (input === "~" || input.startsWith("~/")) {
    const base = typeof home === "string" ? home.trim().replace(/\\+/g, "/") : ""
    if (!base) return ""
    input = base + (input === "~" ? "" : input.slice(1))
  }
  let prefix = ""
  const drive = input.match(/^([a-zA-Z]:)\//)
  if (drive) {
    prefix = drive[1]
    input = input.slice(drive[0].length)
  }
  const absolute = drive || input.startsWith("/")
  if (!absolute) {
    const base = typeof cwd === "string" ? cwd.trim().replace(/\\+/g, "/") : ""
    if (!base) return ""
    const baseDrive = base.match(/^([a-zA-Z]:)\//)
    if (baseDrive) {
      prefix = baseDrive[1]
      input = base.slice(baseDrive[0].length) + "/" + input
    } else {
      input = base.startsWith("/") ? base + "/" + input : "/" + base + "/" + input
    }
  }
  if (unc && !prefix) {
    // A share is absolute in its own right; keep it from being joined to cwd.
    input = input.slice(2)
  }
  let changed = true
  const parts: Array<string> = []
  while (changed) {
    changed = false
    const current: Array<string> = []
    for (const segment of input.split("/")) {
      if (!segment || segment === ".") continue
      if (segment === "..") {
        if (current.length > 0) current.pop()
        changed = true
        continue
      }
      current.push(segment)
    }
    input = current.join("/")
    parts.splice(0, parts.length, ...current)
  }
  return (unc && !prefix ? "/" : "") + prefix + "/" + parts.join("/")
}

/**
 * Separator-boundary prefix test shared by merge and remove: `/a/b` contains
 * `/a/b/c` and `/a/b` itself, never `/a/bc`. Windows drive-letter forms
 * compare case-insensitively because `C:/Repo` and `C:/repo` are the same
 * directory there; POSIX forms keep their case.
 */
export function addDirIsWithin(parent: unknown, child: unknown): boolean {
  const rawParent = typeof parent === "string" ? parent.trim().replace(/\\+/g, "/") : ""
  const rawChild = typeof child === "string" ? child.trim().replace(/\\+/g, "/") : ""
  if (!rawParent || !rawChild) return false
  const windows = /^[a-zA-Z]:\//.test(rawParent) || /^[a-zA-Z]:\//.test(rawChild)
  const left = (windows ? rawParent.toLowerCase() : rawParent).replace(/\/+$/, "")
  const right = (windows ? rawChild.toLowerCase() : rawChild).replace(/\/+$/, "")
  const from = left || (rawParent.startsWith("/") ? "/" : "")
  const to = right || (rawChild.startsWith("/") ? "/" : "")
  if (!from || !to) return false
  if (from === to) return true
  const prefix = from.endsWith("/") ? from : from + "/"
  return to.startsWith(prefix)
}

/**
 * Merge one candidate into the set. A candidate already present, or covered
 * by an existing parent, changes nothing. A candidate that covers existing
 * children replaces them: keeping both would promise the model the same
 * directory twice and cost a line in the prompt section for no extra scope.
 * Sorting is case-insensitive so Windows drive forms do not jump around.
 */
export function addDirMerge(
  existing: unknown,
  candidate: unknown,
): { dirs: Array<string>; added: boolean; reason: string } {
  const sort = (dirs: Array<string>): Array<string> =>
    [...dirs].sort((a, b) => {
      const left = a.toLowerCase()
      const right = b.toLowerCase()
      return left < right ? -1 : left > right ? 1 : 0
    })
  const base: Array<string> = []
  const addUnique = (value: unknown) => {
    const dir = typeof value === "string" ? value.trim().replace(/\\+/g, "/") : ""
    if (dir && !base.some((item) => addDirIsWithin(item, dir))) base.push(dir)
  }
  if (Array.isArray(existing)) {
    for (const item of sort(existing.filter((value): value is string => typeof value === "string").map((value) => value.trim().replace(/\\+/g, "/")))) addUnique(item)
  }
  const item = typeof candidate === "string" ? candidate.trim().replace(/\\+/g, "/") : ""
  if (item) {
    for (const dir of base) {
      if (addDirIsWithin(dir, item)) return { dirs: sort(base), added: false, reason: "duplicate" }
    }
    const next = base.filter((dir) => !addDirIsWithin(item, dir))
    next.push(item)
    return { dirs: sort(next), added: true, reason: "added" }
  }
  return { dirs: sort(base), added: false, reason: "duplicate" }
}

/**
 * Remove an entry and everything under it: a child only present because its
 * parent was added must not survive the parent's removal. Removing a child
 * does NOT remove the parent that covers it.
 */
export function addDirRemove(
  existing: unknown,
  candidate: unknown,
): { dirs: Array<string>; removed: boolean } {
  const base: Array<string> = Array.isArray(existing)
    ? existing.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : []
  const item = typeof candidate === "string" ? candidate.trim().replace(/\\+/g, "/") : ""
  if (!item) return { dirs: [...base], removed: false }
  const kept = base.filter((dir) => !addDirIsWithin(item, dir))
  kept.sort((a, b) => {
    const left = a.toLowerCase()
    const right = b.toLowerCase()
    return left < right ? -1 : left > right ? 1 : 0
  })
  return { dirs: kept, removed: kept.length !== base.length }
}

/**
 * The emitted extension section, same shape as `buildPiPlanModeSection()`.
 * Pure helpers are embedded verbatim through `toString()`, so the code that
 * ships is the code the pure-helper tests exercise.
 */
export function buildPiAddDirSection(): Array<string> {
  return [
    `  // ---- /add-dir: extra directories in scope (always on) ----`,
    `  // Claude Code has /add-dir; Pi has nothing. The set is a session entry`,
    `  // plus ONE system-prompt section, so a directory outside the working`,
    `  // directory is usable with absolute paths and no tool changes. @ completion`,
    `  // and grep/find/ls defaults still start at cwd: rewriting a model's own tool`,
    `  // arguments is a worse trade than telling it to name an absolute path.`,
    `  // No roster mutation, no timers, no watchers, no plan-mode gate.`,
    `  try {`,
    `    const ADD_DIR_LOCAL = ${JSON.stringify(ADD_DIR_ENTRY)};`,
    `    const ADD_DIR_SECTION_LOCAL = ${JSON.stringify(ADD_DIR_SECTION)};`,
    `    const ADD_DIR_STATUS_LOCAL = ${JSON.stringify(ADD_DIR_STATUS_KEY)};`,
    `    const addDirSplit = (${splitAddDirArgs.toString()});`,
    `    const addDirNormalize = (${normalizeAddedDir.toString()});`,
    `    const mergeAddedDir = (${addDirMerge.toString()});`,
    `    const removeAddedDir = (${addDirRemove.toString()});`,
    `    const addDirIsWithin = (${addDirIsWithin.toString()});`,
    `    let addedDirs = [];`,
    `    let addDirCwd = "";`,
    `    let addDirLastBadge = null;`,
    ``,
    `    function addDirHome() {`,
    `      try { return homedir(); } catch { return ""; }`,
    `    }`,
    ``,
    `    // Sorted and byte-stable: Pi diffs sections per turn and patches only`,
    `    // the changed ones, so an unchanged set costs nothing after the first`,
    `    // run. Case-insensitive order keeps Windows drive forms from jumping.`,
    `    function addDirSorted() {`,
    `      return [...addedDirs].sort((a, b) => {`,
    `        const left = a.toLowerCase();`,
    `        const right = b.toLowerCase();`,
    `        return left < right ? -1 : left > right ? 1 : 0;`,
    `      });`,
    `    }`,
    ``,
    `    // A prompt SECTION, not a per-turn message: custom messages would be`,
    `    // appended and persisted every run, and the model would pay for N`,
    `    // copies of the same block. No @ claim, no default-root claim.`,
    `    function addDirBlock(dirs) {`,
    `      return [`,
    `        "The following directories are IN SCOPE for reading and writing. Absolute paths work with every tool.",`,
    `        "They sit outside the working directory. Shell and tool defaults still start at the working",`,
    `        "directory, so name an absolute path when working there.",`,
    `        "Additional directories:",`,
    `        ...dirs,`,
    `      ].join("\\n");`,
    `    }`,
    ``,
    `    // The footer already forwards extension statuses, so a badge needs no`,
    `    // ownership of the footer. Cleared explicitly: leaving a stale "+2 dirs"`,
    `    // after a removal would be worse than showing no badge at all.`,
    `    // A badge is re-rendered after each real change and on resume; force`,
    `    // on resume (and on /list) because a host may have lost its last badge.`,
    `    function addDirPaint(ctx, force) {`,
    `      try {`,
    `        const ui = ctx && ctx.ui;`,
    `        if (!ui) return;`,
    `        const count = addedDirs.length;`,
    `        const key = count === 0 ? "" : "+" + count + " dirs";`,
    `        // The empty key is not a cache hit on the first invocation:`,
    `        // clearing an absent status is still the correct thing to do.`,
    `        if (!force && key && key === addDirLastBadge) return;`,
    `        addDirLastBadge = key;`,
    `        if (count === 0) {`,
    `          try { ui.setStatus(ADD_DIR_STATUS_LOCAL, undefined); } catch {}`,
    `          return;`,
    `        }`,
    `        try { ui.setStatus(ADD_DIR_STATUS_LOCAL, "+" + count + " dirs"); } catch {}`,
    `      } catch {}`,
    `    }`,
    ``,
    `    // Persist once per real change, never per turn. A custom entry never`,
    `    // reaches the model, so this carries zero context cost. A host without`,
    `    // appendEntry keeps the in-session set and simply cannot resume it.`,
    `    function addDirPersist() {`,
    `      try { pi.appendEntry(ADD_DIR_LOCAL, { dirs: [...addedDirs] }); } catch {}`,
    `    }`,
    ``,
    `    function addDirLine(dirs) {`,
    `      return dirs.length === 0 ? "(none)" : dirs.join("\\n  ");`,
    `    }`,
    ``,
    `    // Completions are directory-only and non-recursive: one readdir of the`,
    `    // containing directory, capped so a huge tree cannot flood the UI. The`,
    `    // cached cwd is the fallback for a host that calls this without ctx;`,
    `    // an absolute prefix is resolved on its own terms. A leading command`,
    `    // word is not part of the path being completed.`,
    `    function addDirComplete(prefix, ctx) {`,
    `      try {`,
    `        const raw = typeof prefix === "string" ? prefix : "";`,
    `        // Strip leading whitespace only, never trim: an empty prefix is`,
    `        // the user's request for the directories in cwd, not a missing`,
    `        // path, so it must reach readdir as a "." directory part. A hand-built`,
    `        // call may name a command word first; strip only that word, never`,
    `        // a path's own root. Trailing whitespace belongs to the name stub.`,
    `        let token = raw.replace(/^\\s+/, "");`,
    `        for (const word of ["list", "remove", "add"]) {`,
    `          if (token.startsWith(word + " ")) {`,
    `            token = token.slice(word.length + 1).replace(/^\\s+/, "");`,
    `            break;`,
    `          }`,
    `        }`,
    `        let cwd = addDirCwd;`,
    `        try { if (ctx && typeof ctx.cwd === "string" && ctx.cwd) cwd = ctx.cwd; } catch {}`,
    `        const unified = token.replace(/\\+/g, "/");`,
    `        const cut = unified.lastIndexOf("/");`,
    `        const dirPart = cut >= 0 ? unified.slice(0, cut + 1) : ".";`,
    `        const stub = cut >= 0 ? unified.slice(cut + 1) : unified;`,
    `        const absDir = addDirNormalize(dirPart, cwd, addDirHome());`,
    `        if (!absDir) return null;`,
    `        // normalize() returns the cwd without a trailing slash; the split`,
    `        // consumed ours, so put one back before joining the child name.`,
    `        const baseDir = absDir === "/" || /^[a-zA-Z]:[\\/]$/.test(absDir) ? absDir : absDir + "/";`,
    `        const items = [];`,
    `        for (const entry of readdirSync(baseDir, { withFileTypes: true })) {`,
    `          if (!entry.isDirectory()) continue;`,
    `          const name = entry.name;`,
    `          if (name.toLowerCase().indexOf(stub.toLowerCase()) !== 0) continue;`,
    `          items.push({ value: baseDir + name + "/", label: name + "/" });`,
    `          if (items.length >= 50) break;`,
    `        }`,
    `        return items.length > 0 ? items : null;`,
    `      } catch {`,
    `        return null;`,
    `      }`,
    `    }`,
    ``,
    `    try {`,
    `      pi.registerCommand("add-dir", {`,
    `        description: "Add an extra directory in scope, or list/remove the current set",`,
    `        getArgumentCompletions: (prefix, ctx) => addDirComplete(prefix, ctx),`,
    `        handler: async (args, ctx) => {`,
    `          try {`,
    `            // A leading command word is a subcommand; strip it before the`,
    `            // generic parser, which would otherwise see it as a path token.`,
    `            const rawArgs = typeof args === "string" ? args : "";`,
    `            const parsed = addDirSplit(rawArgs);`,
    `            let cwd = "";`,
    `            try { if (ctx && typeof ctx.cwd === "string" && ctx.cwd) cwd = ctx.cwd; } catch {}`,
    `            if (cwd) addDirCwd = cwd;`,
    `            const home = addDirHome();`,
    ``,
    `            const head = rawArgs.trim().split(/\\s+/, 1)[0].toLowerCase();`,
    `            const isList = head === "list" || head === "ls";`,
    `            const isRemove = head === "remove" || head === "rm";`,
    ``,
    `            if (isList) {`,
    `              const dirs = addDirSorted();`,
    `              const text = dirs.length === 0`,
    `                ? "No additional directories. /add-dir <path> adds one."`,
    `                : "Additional directories (" + dirs.length + "):\\n  " + addDirLine(dirs);`,
    `              try { ctx.ui.notify(text, "info"); } catch {}`,
    `              addDirPaint(ctx, true);`,
    `              return;`,
    `            }`,
    ``,
    `            if (isRemove) {`,
    `              const target = parsed.paths.length > 0 ? addDirNormalize(parsed.paths[0], cwd, home) : "";`,
    `              if (!target) {`,
    `                try { ctx.ui.notify("Usage: /add-dir remove <path>", "warning"); } catch {}`,
    `                return;`,
    `              }`,
    `              const next = removeAddedDir(addedDirs, target);`,
    `              if (!next.removed) {`,
    `                try { ctx.ui.notify(target + " is not in the additional set.", "info"); } catch {}`,
    `                return;`,
    `              }`,
    `              addedDirs = next.dirs;`,
    `              addDirPersist();`,
    `              addDirPaint(ctx, true);`,
    `              try { ctx.ui.notify("Removed " + target + ". Total: " + addedDirs.length + " directo" + (addedDirs.length === 1 ? "ry" : "ries") + ".", "info"); } catch {}`,
    `              return;`,
    `            }`,
    ``,
    `            // Bare command: report the set, then let the user remove one`,
    `            // through the host's own picker. Every UI touch is optional:`,
    `            // a host without select gets the report and nothing else.`,
    `            if (parsed.paths.length === 0) {`,
    `              const dirs = addDirSorted();`,
    `              const text = dirs.length === 0`,
    `                ? "No additional directories. /add-dir <path> adds one."`,
    `                : "Additional directories (" + dirs.length + "):\\n  " + addDirLine(dirs) + "\\n/add-dir remove <path> drops one.";`,
    `              try { ctx.ui.notify(text, "info"); } catch {}`,
    `              try {`,
    `                if (!ctx.hasUI || typeof ctx.ui.select !== "function" || dirs.length === 0) return;`,
    `                const choice = await ctx.ui.select("Additional directories", [...dirs, "Keep all (no change)"]);`,
    `                if (!choice || choice === "Keep all (no change)") return;`,
    `                const next = removeAddedDir(addedDirs, choice);`,
    `                if (!next.removed) return;`,
    `                addedDirs = next.dirs;`,
    `                addDirPersist();`,
    `                addDirPaint(ctx, true);`,
    `                try { ctx.ui.notify("Removed " + choice + ". Total: " + addedDirs.length + ".", "info"); } catch {}`,
    `              } catch {}`,
    `              return;`,
    `            }`,
    ``,
    `            const workDir = addDirNormalize(cwd, cwd, home);`,
    `            const hadDirs = addedDirs.length > 0;`,
    `            const added = [];`,
    `            const skipped = [];`,
    `            for (const rawPath of parsed.paths) {`,
    `              const dir = addDirNormalize(rawPath, cwd, home);`,
    `              if (!dir) {`,
    `                skipped.push(String(rawPath) + " (unusable path)");`,
    `                continue;`,
    `              }`,
    `              let isDir = false;`,
    `              try { isDir = statSync(dir).isDirectory(); } catch {}`,
    `              if (!isDir) {`,
    `                skipped.push(dir + " (not a directory or does not exist)");`,
    `                continue;`,
    `              }`,
    `              if (workDir && addDirIsWithin(workDir, dir) && addDirIsWithin(dir, workDir)) {`,
    `                skipped.push(dir + " (already in scope: working directory)");`,
    `                continue;`,
    `              }`,
    `              const merged = mergeAddedDir(addedDirs, dir);`,
    `              if (merged.added) {`,
    `                addedDirs = merged.dirs;`,
    `                added.push(dir);`,
    `              } else {`,
    `                skipped.push(dir + " (duplicate or covered by an existing directory)");`,
    `              }`,
    `            }`,
    `            // One entry per invocation, only when state actually moved: a`,
    `            // refused path or a repeat add must not grow the transcript.`,
    `            if (added.length > 0) addDirPersist();`,
    `            if (added.length > 0 || hadDirs) addDirPaint(ctx);`,
    `            const report = [];`,
    `            if (added.length > 0) report.push("Added:\\n  " + added.join("\\n  "));`,
    `            if (skipped.length > 0) report.push("Skipped:\\n  " + skipped.join("\\n  "));`,
    `            report.push("Total additional directories: " + addedDirs.length + ".");`,
    `            try { ctx.ui.notify(report.join("\\n"), "info"); } catch {}`,
    `          } catch {}`,
    `        },`,
    `      });`,
    `    } catch {}`,
    ``,
    `    // Every run, whatever messageType: this is a prompt section, not a`,
    `    // per-turn message. Assign only when non-empty and DELETE otherwise, so`,
    `    // an empty set cannot leave a stale block in the diffed sections.`,
    `    try {`,
    `      pi.on("before_agent_start", async (event) => {`,
    `        try {`,
    `          const options = event && event.systemPromptOptions;`,
    `          if (!options || typeof options !== "object") return undefined;`,
    `          if (!options.sections || typeof options.sections !== "object") options.sections = {};`,
    `          if (addedDirs.length === 0) {`,
    `            delete options.sections[ADD_DIR_SECTION_LOCAL];`,
    `            return undefined;`,
    `          }`,
    `          options.sections[ADD_DIR_SECTION_LOCAL] = addDirBlock(addDirSorted());`,
    `          return undefined;`,
    `        } catch {`,
    `          return undefined;`,
    `        }`,
    `      });`,
    `    } catch {}`,
    ``,
    `    // Resume rebuilds from THIS session's own entries and assigns`,
    `    // unconditionally: a fresh or forked session must never inherit the`,
    `    // previous session's set, badge or prompt block. Paths that vanished`,
    `    // are dropped once, in one notification that names each of them.`,
    `    try {`,
    `      pi.on("session_start", async (_event, ctx) => {`,
    `        try {`,
    `          let cwd = "";`,
    `          try { if (ctx && typeof ctx.cwd === "string" && ctx.cwd) cwd = ctx.cwd; } catch {}`,
    `          if (cwd) addDirCwd = cwd;`,
    `          const home = addDirHome();`,
    `          const entries = ctx && ctx.sessionManager && typeof ctx.sessionManager.getEntries === "function"`,
    `            ? ctx.sessionManager.getEntries()`,
    `            : [];`,
    `          let saved = undefined;`,
    `          for (const entry of entries || []) {`,
    `            if (entry && entry.type === "custom" && entry.customType === ADD_DIR_LOCAL) saved = entry.data;`,
    `          }`,
    `          const dirs = saved && Array.isArray(saved.dirs) ? saved.dirs : [];`,
    `          const kept = [];`,
    `          const dropped = [];`,
    `          for (const raw of dirs) {`,
    `            const dir = addDirNormalize(raw, cwd, home);`,
    `            if (!dir || kept.indexOf(dir) >= 0) continue;`,
    `            let usable = false;`,
    `            try { usable = existsSync(dir) && statSync(dir).isDirectory(); } catch {}`,
    `            if (usable) kept.push(dir); else dropped.push(dir || String(raw));`,
    `          }`,
    `          addedDirs = kept;`,
    `          if (dropped.length > 0) {`,
    `            const text = "Additional directories no longer on disk, dropped: " + dropped.join(", ") + ".";`,
    `            try { ctx.ui.notify(text, "warning"); } catch {}`,
    `            // Persist the PRUNED set. Without this the stale paths stay in the`,
    `            // last entry, so every later resume re-prunes and re-warns about`,
    `            // the same directories, and a warning that repeats forever reads as`,
    `            // a live problem rather than the one-time cleanup it was.`,
    `            try { pi.appendEntry(ADD_DIR_LOCAL, { dirs: [...addedDirs] }); } catch {}`,
    `          }`,
    `        } catch { addedDirs = []; }`,
    `        addDirPaint(ctx, true);`,
    `      });`,
    `    } catch {}`,
    `  } catch {}`,
    ``,
  ]
}
