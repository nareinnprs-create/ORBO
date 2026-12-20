import { describe, expect, test } from "bun:test";
import { screenPickedFiles } from "@/components/channels/composer/picked-files";
import {
  classifyAttachment,
  hiddenFilesQuery,
  isHiddenPath,
  MAX_VIDEO_INLINE_BYTES,
  MAX_VIDEO_SIGNED_BYTES,
  MAX_VIDEOS_PER_MESSAGE,
  videoUploadTier,
} from "@/lib/channels/attachments";

/**
 * G33: video attachments (5 per message, 36 MB inline / 15 MB signed URL) and hidden files `@!`.
 */

function file(name: string, type: string, size = 10): File {
  return new File([new Uint8Array(size)], name, { type });
}

describe("G33 video classification and caps", () => {
  test("accepted video types classify as video; other video types are unsupported-video", () => {
    expect(classifyAttachment("video/mp4")).toBe("video");
    expect(classifyAttachment("video/webm")).toBe("video");
    expect(classifyAttachment("video/quicktime")).toBe("video");
    expect(classifyAttachment("video/x-matroska")).toBe("video");
    expect(classifyAttachment("video/x-msvideo")).toBe("video");
    expect(classifyAttachment("video/3gpp")).toBe("unsupported-video");
  });

  test("the caps are the product's numbers: 5 per message, 15 MB signed, 36 MB inline", () => {
    expect(MAX_VIDEOS_PER_MESSAGE).toBe(5);
    expect(MAX_VIDEO_SIGNED_BYTES).toBe(15 * 1024 * 1024);
    expect(MAX_VIDEO_INLINE_BYTES).toBe(36 * 1024 * 1024);
    expect(videoUploadTier(MAX_VIDEO_SIGNED_BYTES)).toBe("inline");
    expect(videoUploadTier(MAX_VIDEO_SIGNED_BYTES + 1)).toBe("signed");
    expect(videoUploadTier(MAX_VIDEO_INLINE_BYTES)).toBe("signed");
    expect(videoUploadTier(MAX_VIDEO_INLINE_BYTES + 1)).toBe("too-large");
  });

  test("screenPickedFiles accepts up to five videos and refuses the sixth", () => {
    const videos = Array.from({ length: 6 }, (_, i) =>
      file(`clip${i}.mp4`, "video/mp4"),
    );
    const screened = screenPickedFiles(videos, { alreadyStaged: 0 });
    expect(screened.accepted).toHaveLength(5);
    expect(screened.rejected).toHaveLength(1);
    expect(screened.rejected[0]?.reason).toContain("at most 5 videos");
  });

  test("screenPickedFiles refuses an oversized video and the signed-tier gap with the route named", () => {
    const tooLarge = screenPickedFiles(
      [file("big.mp4", "video/mp4", MAX_VIDEO_INLINE_BYTES + 1)],
      { alreadyStaged: 0 },
    );
    expect(tooLarge.accepted).toHaveLength(0);
    expect(tooLarge.rejected[0]?.reason).toContain("too large");
    const signedTier = screenPickedFiles(
      [file("mid.mp4", "video/mp4", MAX_VIDEO_SIGNED_BYTES + 1)],
      { alreadyStaged: 0 },
    );
    expect(signedTier.accepted).toHaveLength(0);
    expect(signedTier.rejected[0]?.reason).toContain("signed-URL");
  });

  test("screenPickedFiles counts videos already staged against the cap", () => {
    const screened = screenPickedFiles([file("more.mp4", "video/mp4")], {
      alreadyStaged: 0,
      alreadyStagedVideos: 5,
    });
    expect(screened.accepted).toHaveLength(0);
    expect(screened.rejected[0]?.reason).toContain("at most 5 videos");
  });
});

describe("G33 hidden files `@!`", () => {
  test("the `!` prefix switches the query to include hidden files and is stripped", () => {
    expect(hiddenFilesQuery("!secret")).toEqual({
      includeHidden: true,
      query: "secret",
    });
    expect(hiddenFilesQuery("!")).toEqual({ includeHidden: true, query: "" });
    expect(hiddenFilesQuery("notes")).toEqual({
      includeHidden: false,
      query: "notes",
    });
  });

  test("a path is hidden when any segment starts with a dot", () => {
    expect(isHiddenPath(".env")).toBe(true);
    expect(isHiddenPath("config/.secrets/key")).toBe(true);
    expect(isHiddenPath("src/index.ts")).toBe(false);
    expect(isHiddenPath(".")).toBe(false);
    expect(isHiddenPath("..")).toBe(false);
  });
});
