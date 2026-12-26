import {
  absoluteFolder,
  getDefaultFolder as getDefaultFolderAt,
  setDefaultFolder as setDefaultFolderAt,
} from "../../../../desktop/src/main/services/projects/defaultProjectsFolder";
import { resolveMachineAdeDir } from "./machineLayout";

export { absoluteFolder };

export function getDefaultFolder(home = resolveMachineAdeDir()): Promise<string> {
  return getDefaultFolderAt(home);
}

export function setDefaultFolder(dir: string | null, home = resolveMachineAdeDir()): Promise<string> {
  return setDefaultFolderAt(dir, home);
}
