/**
 * Next.js server start hook. Resolves the Efforts collector's git, gh and nen binaries once,
 * before any request is handled, so no read ever resolves a tool by bare name (on macOS that
 * would reach the `/usr/bin/git` xcode-select shim, which launches xcrun and writes a cache).
 * It also binds the name `git` for nen and gh to that verified binary, and makes the private
 * working directory they run from. All of it lives in one process-wide slot that the API
 * routes' own copy of the runtime module reads too; nothing is ever made twice.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const { effortGitBinding, effortWorkDirectory, resolveEffortTools } =
    await import('./server/efforts/runtime');
  effortGitBinding(resolveEffortTools());
  effortWorkDirectory();
}
