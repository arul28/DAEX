import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { createAcpEventTranslator } from "./acpEventTranslator";
import type { AcpSessionUpdate } from "./acpProtocolTypes";
import { isAntigravityChildToolCallUpdate } from "./antigravityChildToolFilter";
import { acpInlineMedia, buildAcpPromptBlocks, type AcpResolvedAttachment } from "./acpPromptBlocks";

const imagePrompt = ({
  base64Data,
  mimeType,
  uri,
}: {
  base64Data: string;
  mimeType: string;
  uri?: string | null;
}) => ({
  type: "image" as const,
  data: base64Data,
  mimeType,
  ...(uri ? { uri } : {}),
});

function attachment(
  path: string,
  type: AcpResolvedAttachment["type"],
  extra: Partial<AcpResolvedAttachment> = {},
): AcpResolvedAttachment {
  return {
    path,
    type,
    _resolvedPath: path,
    _rootPath: "/lane",
    ...extra,
  } as AcpResolvedAttachment;
}

describe("buildAcpPromptBlocks", () => {
  it("sends supported local images as ACP image blocks", async () => {
    const blocks = await buildAcpPromptBlocks({
      promptText: "Describe this image.",
      attachments: [attachment("assets/example.png", "image")],
      agentSupportsImages: true,
      imagePrompt,
      readAttachmentBytes: async () => Buffer.from("png-bytes"),
    });

    expect(blocks).toEqual([
      { type: "text", text: "Describe this image." },
      { type: "text", text: "\n[Image #1]" },
      { type: "image", data: Buffer.from("png-bytes").toString("base64"), mimeType: "image/png" },
    ]);
  });

  it("keeps unsupported images visible as an explicit provider hint", async () => {
    const blocks = await buildAcpPromptBlocks({
      promptText: "Review the attachment.",
      attachments: [attachment("assets/example.png", "image")],
      agentSupportsImages: false,
      imagePrompt: null,
      readAttachmentBytes: async () => Buffer.from("png-bytes"),
    });

    expect(blocks).toEqual([
      { type: "text", text: "Review the attachment." },
      { type: "text", text: "\n[Image #1]" },
      {
        type: "text",
        text: "\n[Image not inlined: assets/example.png (this model cannot take images inline). Read it from that path if you need to see it.]",
      },
    ]);
  });

  it("forwards image URLs through the dialect image behavior without downloading them", async () => {
    const blocks = await buildAcpPromptBlocks({
      promptText: "Review the remote image.",
      attachments: [attachment("https://example.test/image.webp", "image-url", {
        url: "https://example.test/image.webp",
      })],
      agentSupportsImages: true,
      imagePrompt,
      readAttachmentBytes: async () => {
        throw new Error("the URL must not be downloaded by the host");
      },
    });

    expect(blocks).toEqual([
      { type: "text", text: "Review the remote image." },
      { type: "text", text: "\n[Image #1]" },
      {
        type: "image",
        data: "",
        mimeType: "image/webp",
        uri: "https://example.test/image.webp",
      },
    ]);
  });

  it("includes bounded text files in the ACP request", async () => {
    const blocks = await buildAcpPromptBlocks({
      promptText: "Review the file.",
      attachments: [attachment("README.md", "file")],
      agentSupportsImages: false,
      imagePrompt: null,
      readAttachmentBytes: async () => Buffer.from("# Hello"),
    });

    expect(blocks).toEqual([
      { type: "text", text: "Review the file." },
      { type: "text", text: "\n[File #1: README.md]" },
      { type: "text", text: "\n[File: README.md]\n# Hello" },
    ]);
  });

  describe("audio, video and PDF", () => {
    const mp3 = Buffer.concat([Buffer.from("ID3"), Buffer.alloc(32, 1)]);
    const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypisom"), Buffer.alloc(32, 1)]);
    const pdf = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n");
    const bytesByPath: Record<string, Buffer> = { "/lane/note.mp3": mp3, "/lane/demo.mp4": mp4, "/lane/spec.pdf": pdf };
    const media = [
      attachment("/lane/note.mp3", "file"),
      attachment("/lane/demo.mp4", "file"),
      attachment("/lane/spec.pdf", "file"),
    ];
    const build = (inlineMedia: ReturnType<typeof acpInlineMedia> | undefined, attachments = media) => buildAcpPromptBlocks({
      promptText: "Look.",
      attachments,
      agentSupportsImages: true,
      imagePrompt,
      readAttachmentBytes: async (entry) => bytesByPath[entry.path] ?? Buffer.from("missing"),
      inlineMedia,
    });

    it("gives an agent without media capabilities a path hint for every media file, never an omission", async () => {
      const blocks = await build(undefined);
      const hints = blocks.filter((block) => block.type === "text" && block.text.includes("[File attached ("));
      expect(hints.map((block) => (block as { text: string }).text)).toEqual([
        "\n[File attached (audio/mpeg): /lane/note.mp3] Not sent inline: this model cannot take audio inline. Open it from that path with your tools if you need it.",
        "\n[File attached (video/mp4): /lane/demo.mp4] Not sent inline: this model cannot take video inline. Open it from that path with your tools if you need it.",
        "\n[File attached (application/pdf): /lane/spec.pdf] Not sent inline: this model cannot take PDF inline. Open it from that path with your tools if you need it.",
      ]);
      expect(blocks.some((block) => block.type === "audio" || block.type === "resource")).toBe(false);

      // Bytes that are not the file's kind would make the agent refuse the
      // whole turn, so even an agent that takes audio gets the path instead.
      const fake = attachment("/lane/fake.mp3", "file");
      const fakeBlocks = await build(acpInlineMedia({ audio: true }, undefined), [fake]);
      expect(fakeBlocks.some((block) => block.type === "audio")).toBe(false);
      expect(fakeBlocks).toContainEqual({
        type: "text",
        text: "\n[File attached (audio/mpeg): /lane/fake.mp3] Not sent inline: its bytes are not a readable audio file. Open it from that path with your tools if you need it.",
      });
    });

    it("sends audio as an audio block on promptCapabilities.audio, and video and PDF only for the dialect's kinds", async () => {
      const blocks = await build(acpInlineMedia({ audio: true }, (capabilities) => (capabilities.audio ? ["video", "pdf"] : [])));
      // The audio block follows its path, so an agent whose model cannot hear can open the file.
      const audioIndex = blocks.findIndex((block) => block.type === "audio");
      expect(blocks[audioIndex]).toEqual({ type: "audio", data: mp3.toString("base64"), mimeType: "audio/mpeg" });
      expect(blocks[audioIndex - 1]).toEqual({ type: "text", text: "\n[File attached (audio/mpeg): /lane/note.mp3]" });
      expect(blocks).toContainEqual({
        type: "resource",
        resource: { uri: pathToFileURL("/lane/demo.mp4").href, mimeType: "video/mp4", blob: mp4.toString("base64") },
      });
      expect(blocks).toContainEqual({
        type: "resource",
        resource: { uri: pathToFileURL("/lane/spec.pdf").href, mimeType: "application/pdf", blob: pdf.toString("base64") },
      });
    });
  });

  describe("Antigravity swarm child-tool filtering and mid-word break guard", () => {
    const say = (text: string, messageId?: string): AcpSessionUpdate =>
      ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text }, ...(messageId ? { messageId } : {}) });
    const run = (toolCallId: string): AcpSessionUpdate => ({
      sessionUpdate: "tool_call",
      toolCallId,
      title: "ls",
      kind: "execute",
      status: "in_progress",
      rawInput: { command: "ls" },
    });
    const progress = (toolCallId: string, status: "in_progress" | "completed"): AcpSessionUpdate => ({
      sessionUpdate: "tool_call_update",
      toolCallId,
      status,
    });

    it("identifies Antigravity leaked child <uuid>:<callId> tool updates while preserving parent calls", () => {
      const parentId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const childId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
      expect(isAntigravityChildToolCallUpdate(run(`${childId}:call_1`), parentId)).toBe(true);
      expect(isAntigravityChildToolCallUpdate(progress(`${childId}:call_1`, "completed"), parentId)).toBe(true);
      expect(isAntigravityChildToolCallUpdate(run(`${parentId}:call_1`), parentId)).toBe(false);
      expect(isAntigravityChildToolCallUpdate(run("call_plain"), parentId)).toBe(false);
      expect(isAntigravityChildToolCallUpdate(say("child text"), parentId)).toBe(false);
    });

    it("does not splice paragraph breaks mid-word into explicit messageIds while keeping terminal, CJK, and closed-markdown breaks", () => {
      const translateMessages = (updates: AcpSessionUpdate[]) => {
        const translator = createAcpEventTranslator();
        translator.beginTurn("turn-1");
        const byId = new Map<string, string>();
        for (const update of updates) {
          for (const event of translator.translate(update)) {
            if (event.type !== "text") continue;
            byId.set(event.messageId!, `${byId.get(event.messageId!) ?? ""}${event.text}`);
          }
        }
        return [...byId.values()];
      };
      expect(translateMessages([say("Swarm **ro", "step-1"), run("t1"), say("uted/delegated** cleanly.", "step-1")]))
        .toEqual(["Swarm **routed/delegated** cleanly."]);
      expect(translateMessages([say("I'll check that", "step-1b"), run("t1"), say("Here is the result.", "step-1b")]))
        .toEqual(["I'll check that\n\nHere is the result."]);
      expect(translateMessages([say("I'll check that", "step-1c"), run("t1"), say("**Result:** ok", "step-1c")]))
        .toEqual(["I'll check that\n\n**Result:** ok"]);
      expect(translateMessages([say("完了。", "step-2"), run("t1"), say("次へ。", "step-2")]))
        .toEqual(["完了。\n\n次へ。"]);
      expect(translateMessages([say("**Done.**", "step-3"), run("t1"), say("Next.", "step-3")]))
        .toEqual(["**Done.**\n\nNext."]);
    });
  });
});
