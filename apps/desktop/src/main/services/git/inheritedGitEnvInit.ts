/**
 * Side-effect module: forgets the repository that a Git hook or alias names in
 * the environment (`GIT_DIR`, `GIT_INDEX_FILE`, ...). DAEX names a folder for
 * each Git call, and an inherited `GIT_DIR` wins over that folder: a DAEX
 * started from a hook would read and write the hook's repository for every
 * project. The app, the brain and the CLI import it before anything starts Git
 * or a child process. Git's settings (`GIT_CONFIG_*`, `GIT_SSH_COMMAND`) stay.
 */
import { GIT_PROJECT_ENV } from "./gitReadEnv";

for (const key of Object.keys(GIT_PROJECT_ENV)) delete process.env[key];
