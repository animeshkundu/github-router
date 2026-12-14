# github-router

A reverse proxy that exposes GitHub Copilot as OpenAI and Anthropic compatible API endpoints.

## Build, Lint, and Test Commands

- **Build:**
  `bun run build` (uses tsdown)
- **Dev:**
  `bun run dev`
- **Lint:**
  `bun run lint` (uses typescript-eslint + eslint-config-prettier)
- **Lint all:**
  `bun run lint:all`
- **Lint & Fix staged files:**
  `bunx lint-staged`
- **Test all:**
   `bun run test` (builds, then runs BOTH lanes via `scripts/run-tests.ts`)
- **Test fast lane only:**
   `bun test` (lane 1: `bunfig.toml` sets `pathIgnorePatterns = ["tests/isolated/**"]`, so this silently skips the 77 isolated files)
- **Test single file:**
   `bun test tests/create-chat-completions.test.ts`
- **Typecheck:**
  `bun run typecheck`
- **Start (prod):**
  `bun run start`

## Working with the Harness

- **Batch independent calls:** issue N reads, searches, or `ls` calls in one message; they run concurrently and cost one round trip instead of N turns. The same economy applies inside a shell: chain independent commands into one `bash` call (`a && b` when `b` needs `a` to have succeeded, `a; b` when both should run regardless). Keep dependent calls and two edits of the same file in separate turns.
- **Bound every shell call:** pass `timeout` (seconds) to `bash`/`powershell`; neither has a default, and the process tree is killed at the bound rather than left running. An expired bound means the command was too broad — narrow it and re-issue.

## Code Style Guidelines

- **Imports:**
  Use ESNext syntax. Prefer absolute imports via `~/*` for `src/*` (see `tsconfig.json`).
- **Formatting:**
  Follows Prettier (with `prettier-plugin-packagejson`). Run `bun run lint` to auto-fix.
- **Types:**
  Strict TypeScript (`strict: true`). Prefer explicit types and interfaces over `any`.
- **Naming:**
  Use `camelCase` for variables/functions, `PascalCase` for types/classes.
- **Error Handling:**
  Throw the explicit error classes in `src/lib/error.ts` so a failure names itself; a swallowed error costs more to debug than the throw costs to write.
- **Unused:**
  Unused imports and variables are errors (`noUnusedLocals`, `noUnusedParameters`).
- **Switches:**
  Every `case` ends in `break`, `return`, or a throw (`noFallthroughCasesInSwitch`).
- **Modules:**
  Use ESNext modules, no CommonJS.
- **Testing:**
   Use Bun's built-in test runner. Place tests in `tests/`, name as `*.test.ts`.
- **Linting:**
  Uses `typescript-eslint` + `eslint-config-prettier`. Includes TypeScript-aware linting and consistent formatting.
- **Paths:**
  Use path aliases (`~/*`) for imports from `src/`.
