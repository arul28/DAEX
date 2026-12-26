import type { ComputerUseArtifactView } from "../../../shared/types";
import type { BotId, BotMachineTarget } from "../../../shared/types/bots";
import { base64ToBytes } from "../../lib/base64";
import { playableVideoMime } from "../../lib/playableMedia";
import type { ChatProofReader } from "../chat/agentChatApi";

type Slice = { totalSize: number; rangeEnd: number; content: string; eof: boolean };

/**
 * The pictures and videos a scout's replies cite, from its home. Its proof is
 * never asked of the tab's computer: a scout's page has no project, and its
 * home may be another machine.
 */
export function createBotProofReader(botId: BotId, target: BotMachineTarget): ChatProofReader {
  async function* slices(artifactId: string): AsyncGenerator<Uint8Array<ArrayBuffer>, void> {
    let offset = 0;
    for (;;) {
      const slice = await window.ade.bots.call<Slice>({ botId, method: "chat.readProof", args: { artifactId, offset } }, target);
      yield base64ToBytes(slice.content);
      if (slice.eof || slice.rangeEnd >= slice.totalSize) return;
      if (slice.rangeEnd <= offset) throw new Error("The proof ended early.");
      offset = slice.rangeEnd;
    }
  }
  return {
    get: async (artifactId) => {
      const rows = await window.ade.bots.call<ComputerUseArtifactView[]>({ botId, method: "chat.listProof", args: { artifactId } }, target);
      return rows.find((row) => row.id === artifactId) ?? null;
    },
    read: async (artifact, stop) => {
      const parts: BlobPart[] = [];
      for await (const bytes of slices(artifact.id)) {
        if (stop()) return null;
        parts.push(bytes);
      }
      return new Blob(parts, artifact.mimeType ? { type: playableVideoMime(artifact.mimeType) } : {});
    },
    stream: (artifact) => {
      const source = slices(artifact.id);
      return new ReadableStream<Uint8Array>({
        pull: async (controller) => {
          const next = await source.next();
          if (next.done) controller.close();
          else controller.enqueue(next.value);
        },
        cancel: async () => {
          await source.return();
        },
      }, { highWaterMark: 0 });
    },
  };
}
