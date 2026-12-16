/** A refusal a client can branch on: `code` goes out as `command_result.error.code`. */
export class MachineDesktopError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "MachineDesktopError";
    this.code = code;
  }
}
