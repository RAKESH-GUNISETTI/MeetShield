/**
 * Pure, dependency-free, browser-local ISO BMFF (MP4 / MOV) container and codec inspector.
 *
 * Reads only small box headers and the `moov` atom via bounded Blob slices so large files
 * are never loaded wholly into memory. Does not modify media bytes or upload anything.
 */

export type Mp4ContainerProbe = {
  isIsoBmff: boolean;
  majorBrand: string | null;
  hasMoov: boolean;
  hasVideoTrack: boolean;
  hasAudioTrack: boolean;
  videoCodecs: string[];
  audioCodecs: string[];
  truncated: boolean;
  probeError: string | null;
};

const MAX_MOOV_BYTES = 16 * 1024 * 1024;
const MAX_TOP_LEVEL_BOXES = 256;
const MAX_NESTED_BOXES = 4096;

const VIDEO_CODEC_LABELS: Record<string, string> = {
  avc1: "H.264 / AVC (avc1)",
  avc3: "H.264 / AVC (avc3)",
  hvc1: "H.265 / HEVC (hvc1)",
  hev1: "H.265 / HEVC (hev1)",
  mp4v: "MPEG-4 Part 2 (mp4v)",
  av01: "AV1 (av01)",
  vp08: "VP8 (vp08)",
  vp09: "VP9 (vp09)",
  encv: "Encrypted video (DRM/CENC)",
  jpeg: "Motion JPEG (jpeg)",
  mjpa: "Motion JPEG-A (mjpa)",
  apcn: "Apple ProRes 422 (apcn)",
  apch: "Apple ProRes 422 HQ (apch)",
  apcs: "Apple ProRes 422 LT (apcs)",
  apco: "Apple ProRes 422 Proxy (apco)",
  ap4h: "Apple ProRes 4444 (ap4h)",
};

const AUDIO_CODEC_LABELS: Record<string, string> = {
  mp4a: "AAC / MPEG-4 Audio (mp4a)",
  Opus: "Opus",
  fLaC: "FLAC",
  "ac-3": "AC-3 / Dolby Digital",
  "ec-3": "E-AC-3 / Dolby Digital Plus",
  enca: "Encrypted audio (DRM/CENC)",
  sowt: "Uncompressed PCM (sowt)",
  twos: "Uncompressed PCM (twos)",
};

const CHROMIUM_INCOMPATIBLE_VIDEO_CODECS = new Set([
  "mp4v",
  "encv",
  "apcn",
  "apch",
  "apcs",
  "apco",
  "ap4h",
  "mjpa",
]);

function readFourCC(view: DataView, offset: number): string {
  return String.fromCharCode(
    view.getUint8(offset),
    view.getUint8(offset + 1),
    view.getUint8(offset + 2),
    view.getUint8(offset + 3),
  );
}

function readBoxHeader(
  bytes: Uint8Array,
  offset: number,
  limit: number,
): { type: string; headerSize: number; boxSize: number } | null {
  if (offset + 8 > limit || offset + 8 > bytes.byteLength) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let size = view.getUint32(offset, false);
  const type = readFourCC(view, offset + 4);
  let headerSize = 8;

  if (size === 1) {
    if (offset + 16 > limit || offset + 16 > bytes.byteLength) return null;
    const high = view.getUint32(offset + 8, false);
    const low = view.getUint32(offset + 12, false);
    size = high * 0x1_0000_0000 + low;
    headerSize = 16;
  } else if (size === 0) {
    size = limit - offset;
  }

  if (!Number.isFinite(size) || size < headerSize || offset + size > limit) {
    return null;
  }
  return { type, headerSize, boxSize: size };
}

async function readBlobSlice(blob: Blob, start: number, end: number): Promise<ArrayBuffer> {
  const slice = blob.slice(start, end);
  if (typeof slice.arrayBuffer === "function") {
    return slice.arrayBuffer();
  }
  return new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error ?? new Error("Could not read container slice."));
    reader.readAsArrayBuffer(slice);
  });
}

export function formatVideoCodecLabel(fourcc: string): string {
  return VIDEO_CODEC_LABELS[fourcc] ?? fourcc;
}

export function formatAudioCodecLabel(fourcc: string): string {
  return AUDIO_CODEC_LABELS[fourcc] ?? fourcc;
}

/**
 * Inspect an in-memory `moov` atom payload to collect handler types and `stsd` sample entry FourCCs.
 */
export function parseMoovBox(moovBytes: Uint8Array): {
  hasVideoTrack: boolean;
  hasAudioTrack: boolean;
  videoCodecs: string[];
  audioCodecs: string[];
} {
  let hasVideoTrack = false;
  let hasAudioTrack = false;
  const videoCodecs = new Set<string>();
  const audioCodecs = new Set<string>();

  const view = new DataView(moovBytes.buffer, moovBytes.byteOffset, moovBytes.byteLength);
  let visited = 0;

  function parseTrack(start: number, end: number) {
    let handlerType: string | null = null;
    const codecs: string[] = [];

    const walkTrack = (pos: number, limit: number) => {
      let cursor = pos;
      while (cursor + 8 <= limit && visited < MAX_NESTED_BOXES) {
        visited += 1;
        const header = readBoxHeader(moovBytes, cursor, limit);
        if (!header) break;
        const bodyStart = cursor + header.headerSize;
        const bodyEnd = cursor + header.boxSize;

        if (header.type === "hdlr" && bodyStart + 12 <= bodyEnd) {
          handlerType = readFourCC(view, bodyStart + 8);
        } else if (header.type === "stsd" && bodyStart + 8 <= bodyEnd) {
          const entryCount = view.getUint32(bodyStart + 4, false);
          let entryCursor = bodyStart + 8;
          for (let i = 0; i < entryCount && i < 16 && entryCursor + 8 <= bodyEnd; i++) {
            const entry = readBoxHeader(moovBytes, entryCursor, bodyEnd);
            if (!entry) break;
            codecs.push(entry.type);
            entryCursor += entry.boxSize;
          }
        } else if (header.type === "mdia" || header.type === "minf" || header.type === "stbl") {
          walkTrack(bodyStart, bodyEnd);
        }
        cursor = bodyEnd;
      }
    };

    walkTrack(start, end);

    if (handlerType === "vide") {
      hasVideoTrack = true;
      for (const codec of codecs) videoCodecs.add(codec);
    } else if (handlerType === "soun") {
      hasAudioTrack = true;
      for (const codec of codecs) audioCodecs.add(codec);
    }
  }

  let cursor = 0;
  while (cursor + 8 <= moovBytes.byteLength && visited < MAX_NESTED_BOXES) {
    visited += 1;
    const header = readBoxHeader(moovBytes, cursor, moovBytes.byteLength);
    if (!header) break;
    if (header.type === "trak") {
      parseTrack(cursor + header.headerSize, cursor + header.boxSize);
    }
    cursor += header.boxSize;
  }

  return {
    hasVideoTrack,
    hasAudioTrack,
    videoCodecs: Array.from(videoCodecs),
    audioCodecs: Array.from(audioCodecs),
  };
}

export async function probeMp4Container(blob: Blob): Promise<Mp4ContainerProbe> {
  const empty: Mp4ContainerProbe = {
    isIsoBmff: false,
    majorBrand: null,
    hasMoov: false,
    hasVideoTrack: false,
    hasAudioTrack: false,
    videoCodecs: [],
    audioCodecs: [],
    truncated: false,
    probeError: null,
  };

  if (blob.size < 12) return { ...empty, truncated: true };

  try {
    let offset = 0;
    let boxes = 0;
    let isIsoBmff = false;
    let majorBrand: string | null = null;
    let hasMoov = false;
    let truncated = false;
    let moovBytes: Uint8Array | null = null;

    while (offset + 8 <= blob.size && boxes < MAX_TOP_LEVEL_BOXES) {
      boxes += 1;
      const headBuf = await readBlobSlice(blob, offset, Math.min(blob.size, offset + 16));
      const headBytes = new Uint8Array(headBuf);
      const view = new DataView(headBytes.buffer, headBytes.byteOffset, headBytes.byteLength);

      if (headBytes.byteLength < 8) {
        truncated = true;
        break;
      }

      let boxSize = view.getUint32(0, false);
      const type = readFourCC(view, 4);
      let headerSize = 8;

      if (boxSize === 1) {
        if (headBytes.byteLength < 16) {
          truncated = true;
          break;
        }
        const high = view.getUint32(8, false);
        const low = view.getUint32(12, false);
        boxSize = high * 0x1_0000_0000 + low;
        headerSize = 16;
      } else if (boxSize === 0) {
        boxSize = blob.size - offset;
      }

      if (!Number.isFinite(boxSize) || boxSize < headerSize) {
        truncated = true;
        break;
      }

      if (offset + boxSize > blob.size) {
        truncated = true;
        break;
      }

      if (type === "ftyp") {
        isIsoBmff = true;
        if (boxSize >= headerSize + 4) {
          const brandBuf = await readBlobSlice(blob, offset + headerSize, offset + headerSize + 4);
          const brandBytes = new Uint8Array(brandBuf);
          majorBrand = readFourCC(new DataView(brandBytes.buffer), 0);
        }
      } else if (type === "moov") {
        hasMoov = true;
        const payloadSize = boxSize - headerSize;
        if (payloadSize <= MAX_MOOV_BYTES) {
          const buf = await readBlobSlice(blob, offset + headerSize, offset + boxSize);
          moovBytes = new Uint8Array(buf);
        }
        break;
      }

      offset += boxSize;
    }

    if (!isIsoBmff) {
      return { ...empty, hasMoov, truncated };
    }

    if (!moovBytes) {
      return {
        ...empty,
        isIsoBmff: true,
        majorBrand,
        hasMoov,
        truncated,
      };
    }

    const parsed = parseMoovBox(moovBytes);
    return {
      isIsoBmff: true,
      majorBrand,
      hasMoov: true,
      hasVideoTrack: parsed.hasVideoTrack,
      hasAudioTrack: parsed.hasAudioTrack,
      videoCodecs: parsed.videoCodecs,
      audioCodecs: parsed.audioCodecs,
      truncated,
      probeError: null,
    };
  } catch (error) {
    return {
      ...empty,
      probeError: error instanceof Error ? error.message : "Container header read failed.",
    };
  }
}

export function describeMediaDecodeFailure(input: {
  mediaErrorCode?: number | null;
  mediaErrorMessage?: string | null;
  probe: Mp4ContainerProbe | null;
  fallbackMessage: string;
}): string {
  const { mediaErrorCode = null, mediaErrorMessage = null, probe, fallbackMessage } = input;
  const codeLabel =
    mediaErrorCode === 1
      ? "MEDIA_ERR_ABORTED (1)"
      : mediaErrorCode === 2
        ? "MEDIA_ERR_NETWORK (2)"
        : mediaErrorCode === 3
          ? "MEDIA_ERR_DECODE (3)"
          : mediaErrorCode === 4
            ? "MEDIA_ERR_SRC_NOT_SUPPORTED (4)"
            : null;
  const detailSuffix =
    mediaErrorMessage && mediaErrorMessage.trim().length > 0
      ? ` Browser detail: ${mediaErrorMessage.trim()}`
      : "";

  if (probe?.isIsoBmff) {
    if (!probe.hasMoov) {
      return `MP4/MOV container is missing a readable movie header (moov atom)${probe.truncated ? " and appears truncated" : ""}. Re-export the recording with a finalized header or faststart enabled.${codeLabel ? ` [${codeLabel}]` : ""}${detailSuffix}`;
    }

    if (!probe.hasVideoTrack && probe.hasAudioTrack) {
      const audioSummary = probe.audioCodecs.map(formatAudioCodecLabel).join(", ") || "unknown";
      return `The selected MP4/MOV file contains audio only (${audioSummary}) and no video stream. Video sampling requires a video track.${codeLabel ? ` [${codeLabel}]` : ""}${detailSuffix}`;
    }

    const incompatible = probe.videoCodecs.filter((codec) =>
      CHROMIUM_INCOMPATIBLE_VIDEO_CODECS.has(codec),
    );
    if (incompatible.length > 0) {
      const labels = incompatible.map(formatVideoCodecLabel).join(", ");
      const hint = incompatible.includes("encv")
        ? "Encrypted/DRM-protected video cannot be decoded in the browser."
        : "This browser cannot decode this video codec natively. Re-encode a local copy to H.264 (avc1) or WebM/VP9 (for example: ffmpeg -i input.mp4 -c:v libx264 -pix_fmt yuv420p -movflags +faststart output.mp4) and re-run analysis.";
      return `Unsupported video codec: ${labels} in MP4/MOV container. ${hint}${codeLabel ? ` [${codeLabel}]` : ""}${detailSuffix}`;
    }

    if (probe.videoCodecs.length > 0 && codeLabel) {
      const labels = probe.videoCodecs.map(formatVideoCodecLabel).join(", ");
      return `Browser decoder failed (${codeLabel}) for MP4/MOV video codec ${labels}.${detailSuffix}`;
    }
  }

  if (codeLabel) {
    return `${fallbackMessage} (${codeLabel}).${detailSuffix}`;
  }

  return `${fallbackMessage}${detailSuffix}`;
}
