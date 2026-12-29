/**
 * Browser-local software video decoder fallback powered by LGPL-2.1 libav.js (avbridge variant).
 *
 * Loaded lazily ONLY when the browser's native HTMLVideoElement cannot decode a local file
 * (for example, MPEG-4 Part 2 / mp4v, DivX, Xvid, WMV3, or legacy AVI containers).
 * All decoding stays strictly in the browser; no media leaves the device.
 */

import { isAbortError, throwIfAborted } from "@/lib/forensic/shared-frame-sampling";

export const SOFTWARE_DECODER_BASE_URL = "/libav/avbridge";
export const SOFTWARE_DECODER_ENTRY_URL = `${SOFTWARE_DECODER_BASE_URL}/libav-avbridge.mjs`;

const MAX_PACKETS_PER_READ_BYTES = 256 * 1024;
const MAX_TOTAL_DECODE_PACKETS = 7200; // e.g., 120s * 60fps safety cap
const DECODE_PACKET_BATCH_SIZE = 16;

type LibavPlaneLayout = { offset: number; stride: number };

type LibavFrame = {
  data: Uint8Array;
  layout?: LibavPlaneLayout[];
  width: number;
  height: number;
  format: number;
  pts: number;
  ptshi: number;
};

type LibavStream = {
  index: number;
  codec_type: number;
  codec_id: number;
  codecpar: number;
  duration: number;
  time_base_num: number;
  time_base_den: number;
  nb_frames?: number;
};

type LibavPacket = {
  data: Uint8Array;
  pts?: number;
  ptshi?: number;
  stream_index?: number;
};

type LibavInstance = {
  AVMEDIA_TYPE_VIDEO: number;
  AV_PIX_FMT_YUV420P: number;
  AV_PIX_FMT_YUVJ420P: number;
  AV_PIX_FMT_YUV422P: number;
  AV_PIX_FMT_YUV444P: number;
  AV_PIX_FMT_NV12: number;
  AVERROR_EOF: number;
  EAGAIN: number;
  i64tof64(lo: number, hi: number): number;
  writeFile(name: string, data: Uint8Array): Promise<void>;
  unlink(name: string): Promise<void>;
  ff_init_demuxer_file(name: string): Promise<[number, LibavStream[]]>;
  ff_init_decoder(
    codecId: number,
    config?: { codecpar?: number },
  ): Promise<[number, number, number, number]>;
  ff_read_frame_multi(
    fmtCtx: number,
    pkt: number,
    config?: { limit?: number },
  ): Promise<[number, Record<number, LibavPacket[]>]>;
  ff_decode_multi(
    codecCtx: number,
    pkt: number,
    frame: number,
    packets: LibavPacket[],
    fin?: boolean,
  ): Promise<LibavFrame[]>;
  av_packet_alloc(): Promise<number>;
  av_packet_free_js(pkt: number): Promise<void>;
  ff_free_decoder(codecCtx: number, pkt: number, frame: number): Promise<void>;
  avformat_close_input_js(fmtCtx: number): Promise<void>;
  AVFormatContext_duration(fmtCtx: number): Promise<number>;
  terminate(): void;
};

type LibavFactoryModule = {
  LibAV: (opts: { noworker?: boolean; variant?: string; base?: string }) => Promise<LibavInstance>;
};

let libavModulePromise: Promise<LibavFactoryModule> | null = null;

async function loadLibavFactory(): Promise<LibavFactoryModule> {
  if (!libavModulePromise) {
    const entryUrl = SOFTWARE_DECODER_ENTRY_URL;
    libavModulePromise = import(/* @vite-ignore */ entryUrl)
      .then((mod) => {
        const factory = (mod.default ?? mod) as LibavFactoryModule;
        if (!factory || typeof factory.LibAV !== "function") {
          throw new Error("Software video decoder module did not export LibAV().");
        }
        return factory;
      })
      .catch((error) => {
        libavModulePromise = null;
        throw error;
      });
  }
  return libavModulePromise;
}

function clampByte(value: number): number {
  return value < 0 ? 0 : value > 255 ? 255 : value;
}

/**
 * Pure BT.601 planar YUV -> RGBA converter supporting YUV420P, YUVJ420P, YUV422P, YUV444P, and NV12.
 * Honors per-plane byte offsets and line strides from libav `frame.layout`.
 */
export function convertLibavFrameToRgba(
  frame: Pick<LibavFrame, "data" | "layout" | "width" | "height" | "format">,
  pixelFormats: {
    yuv420p: number;
    yuvj420p: number;
    yuv422p: number;
    yuv444p: number;
    nv12: number;
  },
): Uint8ClampedArray {
  const { width, height, data, format } = frame;
  const rgba = new Uint8ClampedArray(width * height * 4);
  const fullRange = format === pixelFormats.yuvj420p;

  const is420 = format === pixelFormats.yuv420p || format === pixelFormats.yuvj420p;
  const is422 = format === pixelFormats.yuv422p;
  const is444 = format === pixelFormats.yuv444p;
  const isNv12 = format === pixelFormats.nv12;

  if (!is420 && !is422 && !is444 && !isNv12) {
    throw new Error(`Unsupported software-decoded pixel format (${format}).`);
  }

  const layout = frame.layout ?? [
    { offset: 0, stride: width },
    { offset: width * height, stride: is444 ? width : Math.ceil(width / 2) },
    {
      offset:
        width * height +
        (is444
          ? width * height
          : is422
            ? Math.ceil(width / 2) * height
            : Math.ceil(width / 2) * Math.ceil(height / 2)),
      stride: is444 ? width : Math.ceil(width / 2),
    },
  ];

  const yPlane = layout[0]!;
  const uPlane = layout[1]!;
  const vPlane = layout[2] ?? uPlane;

  for (let y = 0; y < height; y++) {
    const yRow = yPlane.offset + y * yPlane.stride;
    const chromaRow = is420 || isNv12 ? y >> 1 : y;
    const uRow = uPlane.offset + chromaRow * uPlane.stride;
    const vRow = vPlane.offset + chromaRow * vPlane.stride;
    const outRow = y * width * 4;

    for (let x = 0; x < width; x++) {
      const yRaw = data[yRow + x] ?? 0;
      let uRaw: number;
      let vRaw: number;

      if (isNv12) {
        const uvOffset = uRow + (x & ~1);
        uRaw = data[uvOffset] ?? 128;
        vRaw = data[uvOffset + 1] ?? 128;
      } else {
        const chromaCol = is444 ? x : x >> 1;
        uRaw = data[uRow + chromaCol] ?? 128;
        vRaw = data[vRow + chromaCol] ?? 128;
      }

      const d = uRaw - 128;
      const e = vRaw - 128;
      let r: number;
      let g: number;
      let b: number;

      if (fullRange) {
        r = yRaw + 1.402 * e;
        g = yRaw - 0.344136 * d - 0.714136 * e;
        b = yRaw + 1.772 * d;
      } else {
        const c = yRaw - 16;
        r = 1.164383 * c + 1.596027 * e;
        g = 1.164383 * c - 0.391762 * d - 0.812968 * e;
        b = 1.164383 * c + 2.017232 * d;
      }

      const outIdx = outRow + x * 4;
      rgba[outIdx] = clampByte(Math.round(r));
      rgba[outIdx + 1] = clampByte(Math.round(g));
      rgba[outIdx + 2] = clampByte(Math.round(b));
      rgba[outIdx + 3] = 255;
    }
  }

  return rgba;
}

/**
 * Memory-bounded BT.601 planar YUV -> scaled RGBA converter.
 * Directly samples source coordinates onto a fixed target buffer (e.g., 320x180 for rPPG ROI extraction)
 * without allocating a full-resolution intermediate RGBA buffer.
 */
export function convertLibavFrameToScaledRgba(
  frame: Pick<LibavFrame, "data" | "layout" | "width" | "height" | "format">,
  targetWidth: number,
  targetHeight: number,
  pixelFormats: {
    yuv420p: number;
    yuvj420p: number;
    yuv422p: number;
    yuv444p: number;
    nv12: number;
  },
): Uint8ClampedArray {
  const { width, height, data, format } = frame;
  if (targetWidth <= 0 || targetHeight <= 0) {
    throw new RangeError("Target dimensions must be positive integers.");
  }
  const rgba = new Uint8ClampedArray(targetWidth * targetHeight * 4);
  const fullRange = format === pixelFormats.yuvj420p;

  const is420 = format === pixelFormats.yuv420p || format === pixelFormats.yuvj420p;
  const is422 = format === pixelFormats.yuv422p;
  const is444 = format === pixelFormats.yuv444p;
  const isNv12 = format === pixelFormats.nv12;

  if (!is420 && !is422 && !is444 && !isNv12) {
    throw new Error(`Unsupported software-decoded pixel format (${format}).`);
  }

  const layout = frame.layout ?? [
    { offset: 0, stride: width },
    { offset: width * height, stride: is444 ? width : Math.ceil(width / 2) },
    {
      offset:
        width * height +
        (is444
          ? width * height
          : is422
            ? Math.ceil(width / 2) * height
            : Math.ceil(width / 2) * Math.ceil(height / 2)),
      stride: is444 ? width : Math.ceil(width / 2),
    },
  ];

  const yPlane = layout[0]!;
  const uPlane = layout[1]!;
  const vPlane = layout[2] ?? uPlane;

  for (let ty = 0; ty < targetHeight; ty++) {
    const sy = Math.min(height - 1, Math.floor(((ty + 0.5) * height) / targetHeight));
    const yRow = yPlane.offset + sy * yPlane.stride;
    const chromaRow = is420 || isNv12 ? sy >> 1 : sy;
    const uRow = uPlane.offset + chromaRow * uPlane.stride;
    const vRow = vPlane.offset + chromaRow * vPlane.stride;
    const outRow = ty * targetWidth * 4;

    for (let tx = 0; tx < targetWidth; tx++) {
      const sx = Math.min(width - 1, Math.floor(((tx + 0.5) * width) / targetWidth));
      const yRaw = data[yRow + sx] ?? 0;
      let uRaw: number;
      let vRaw: number;

      if (isNv12) {
        const uvOffset = uRow + (sx & ~1);
        uRaw = data[uvOffset] ?? 128;
        vRaw = data[uvOffset + 1] ?? 128;
      } else {
        const chromaCol = is444 ? sx : sx >> 1;
        uRaw = data[uRow + chromaCol] ?? 128;
        vRaw = data[vRow + chromaCol] ?? 128;
      }

      const d = uRaw - 128;
      const e = vRaw - 128;
      let r: number;
      let g: number;
      let b: number;

      if (fullRange) {
        r = yRaw + 1.402 * e;
        g = yRaw - 0.344136 * d - 0.714136 * e;
        b = yRaw + 1.772 * d;
      } else {
        const c = yRaw - 16;
        r = 1.164383 * c + 1.596027 * e;
        g = 1.164383 * c - 0.391762 * d - 0.812968 * e;
        b = 1.164383 * c + 2.017232 * d;
      }

      const outIdx = outRow + tx * 4;
      rgba[outIdx] = clampByte(Math.round(r));
      rgba[outIdx + 1] = clampByte(Math.round(g));
      rgba[outIdx + 2] = clampByte(Math.round(b));
      rgba[outIdx + 3] = 255;
    }
  }

  return rgba;
}

export type SoftwareDecodedSample = {
  requestedTimestampSec: number;
  actualTimestampSec: number;
  width: number;
  height: number;
  rgba: Uint8ClampedArray;
};

export type SoftwareDecodedVideo = {
  durationSec: number;
  width: number;
  height: number;
  hasAudioStreamInContainer: boolean;
  samples: SoftwareDecodedSample[];
  codecId: number;
};

/**
 * Demux and decode up to `sampleCount` representative frames across a local media file
 * strictly in browser memory using the LGPL libav.js WASM build.
 *
 * Streams packets and frames in bounded batches so full-resolution decoded frame arrays are
 * never retained simultaneously in the JS heap. Optional `onRppgFrame` receives downscaled
 * RGBA buffers on the nominal rPPG grid and must release/consume each frame immediately.
 */
export async function decodeVideoSamplesWithSoftwareDecoder(input: {
  file: File;
  sampleCount: number;
  maxDurationSec: number;
  maxWidth: number;
  maxHeight: number;
  signal?: AbortSignal;
  onMetadata?: (metadata: { durationSec: number; width: number; height: number }) => Promise<void>;
  rppg?: {
    targetRateHz: number;
    maxFrames: number;
    width: number;
    height: number;
    onFrame: (sample: SoftwareDecodedSample, captureSequence: number) => Promise<void>;
  };
}): Promise<SoftwareDecodedVideo> {
  throwIfAborted(input.signal);
  const factory = await loadLibavFactory();
  throwIfAborted(input.signal);

  const libav = await factory.LibAV({
    noworker: true,
    variant: "avbridge",
    base: SOFTWARE_DECODER_BASE_URL,
  });

  const virtualName = `ms-${Date.now()}-${Math.random().toString(16).slice(2)}.bin`;
  let fmtCtx = 0;
  let codecCtx = 0;
  let pkt = 0;
  let frame = 0;
  let readPkt = 0;
  let wroteFile = false;

  try {
    const fileBytes = new Uint8Array(await input.file.arrayBuffer());
    throwIfAborted(input.signal);
    await libav.writeFile(virtualName, fileBytes);
    fileBytes.fill(0);
    wroteFile = true;

    const [openedFmtCtx, streams] = await libav.ff_init_demuxer_file(virtualName);
    fmtCtx = openedFmtCtx;
    const videoStream = streams.find((s) => s.codec_type === libav.AVMEDIA_TYPE_VIDEO);
    if (!videoStream) {
      throw new Error("Container contains no decodable video stream.");
    }
    const hasAudioStreamInContainer = streams.some(
      (s) => s.codec_type !== libav.AVMEDIA_TYPE_VIDEO,
    );

    const fmtDurationUs = await libav.AVFormatContext_duration(fmtCtx);
    const rawDurationSec =
      Number.isFinite(videoStream.duration) && videoStream.duration > 0
        ? videoStream.duration
        : fmtDurationUs > 0
          ? fmtDurationUs / 1_000_000
          : 0;

    if (!Number.isFinite(rawDurationSec) || rawDurationSec <= 0) {
      throw new Error("The selected file has no valid video duration.");
    }
    if (rawDurationSec > input.maxDurationSec) {
      throw new Error(`Video duration exceeds the ${input.maxDurationSec}-second analysis limit.`);
    }

    const [, openedCodecCtx, openedPkt, openedFrame] = await libav.ff_init_decoder(
      videoStream.codec_id,
      { codecpar: videoStream.codecpar },
    );
    codecCtx = openedCodecCtx;
    pkt = openedPkt;
    frame = openedFrame;
    readPkt = await libav.av_packet_alloc();

    const timeBase =
      videoStream.time_base_den > 0
        ? videoStream.time_base_num / videoStream.time_base_den
        : 1 / 1000;
    const fallbackFrameDurationSec =
      videoStream.nb_frames && videoStream.nb_frames > 0
        ? rawDurationSec / videoStream.nb_frames
        : 1 / 30;

    const pixelFormats = {
      yuv420p: libav.AV_PIX_FMT_YUV420P,
      yuvj420p: libav.AV_PIX_FMT_YUVJ420P,
      yuv422p: libav.AV_PIX_FMT_YUV422P,
      yuv444p: libav.AV_PIX_FMT_YUV444P,
      nv12: libav.AV_PIX_FMT_NV12,
    };

    const targets = Array.from({ length: input.sampleCount }, (_, index) =>
      Math.min(
        Math.max(0, rawDurationSec - 0.05),
        (rawDurationSec * (index + 0.5)) / input.sampleCount,
      ),
    );
    const sampleCandidates: Array<{ sample: SoftwareDecodedSample; diff: number } | null> =
      Array.from({ length: targets.length }, () => null);

    const rppgConfig = input.rppg;
    const rppgFrameCount = rppgConfig
      ? Math.min(
          rppgConfig.maxFrames,
          Math.max(1, Math.ceil(rawDurationSec * rppgConfig.targetRateHz)),
        )
      : 0;
    let nextRppgIndex = 0;
    let lastProcessedFrame: LibavFrame | null = null;
    let lastProcessedPtsSec = 0;
    let videoWidth = 0;
    let videoHeight = 0;
    let totalFramesDecoded = 0;
    let metadataNotified = false;

    const emitRppgFrame = async (f: LibavFrame, ptsSec: number, targetIndex: number) => {
      if (!rppgConfig) return;
      const requestedTimestampSec = Math.min(
        Math.max(0, rawDurationSec - 0.001),
        targetIndex / rppgConfig.targetRateHz,
      );
      const rgba = convertLibavFrameToScaledRgba(
        f,
        rppgConfig.width,
        rppgConfig.height,
        pixelFormats,
      );
      try {
        await rppgConfig.onFrame(
          {
            requestedTimestampSec,
            actualTimestampSec: Number(ptsSec.toFixed(4)),
            width: rppgConfig.width,
            height: rppgConfig.height,
            rgba,
          },
          targetIndex,
        );
      } finally {
        rgba.fill(0);
      }
    };

    const handleDecodedFrame = async (f: LibavFrame) => {
      throwIfAborted(input.signal);
      if (totalFramesDecoded === 0) {
        if (f.width <= 0 || f.height <= 0) {
          throw new Error("Software-decoded video reported invalid frame dimensions.");
        }
        if (f.width > input.maxWidth || f.height > input.maxHeight) {
          throw new Error(
            `Video resolution exceeds the ${input.maxWidth}x${input.maxHeight} analysis limit.`,
          );
        }
        videoWidth = f.width;
        videoHeight = f.height;
        if (!metadataNotified && input.onMetadata) {
          metadataNotified = true;
          await input.onMetadata({
            durationSec: rawDurationSec,
            width: videoWidth,
            height: videoHeight,
          });
          throwIfAborted(input.signal);
        }
      }

      const rawPts = libav.i64tof64(f.pts, f.ptshi);
      const ptsSec =
        Number.isFinite(rawPts) && rawPts >= 0
          ? rawPts * timeBase
          : totalFramesDecoded * fallbackFrameDurationSec;
      totalFramesDecoded++;

      // Update closest candidate for each of the bounded 14-window samples.
      // Only materialize full-res RGBA when this frame improves a slot.
      for (let i = 0; i < targets.length; i++) {
        const targetSec = targets[i]!;
        const diff = Math.abs(ptsSec - targetSec);
        const current = sampleCandidates[i];
        if (!current || diff < current.diff) {
          current?.sample.rgba.fill(0);
          sampleCandidates[i] = {
            diff,
            sample: {
              requestedTimestampSec: targetSec,
              actualTimestampSec: Number(ptsSec.toFixed(4)),
              width: f.width,
              height: f.height,
              rgba: convertLibavFrameToRgba(f, pixelFormats),
            },
          };
        }
      }

      // Stream rPPG target frames directly at nominal rppg.targetRateHz with bounded memory.
      if (rppgConfig && nextRppgIndex < rppgFrameCount) {
        while (nextRppgIndex < rppgFrameCount) {
          const requestedSec = Math.min(
            Math.max(0, rawDurationSec - 0.001),
            nextRppgIndex / rppgConfig.targetRateHz,
          );
          if (ptsSec + 1e-6 < requestedSec) break;
          // Choose closer between previous frame (if available) and current frame
          const usePrev =
            lastProcessedFrame !== null &&
            Math.abs(lastProcessedPtsSec - requestedSec) < Math.abs(ptsSec - requestedSec);
          const chosenFrame = usePrev ? lastProcessedFrame! : f;
          const chosenPts = usePrev ? lastProcessedPtsSec : ptsSec;
          await emitRppgFrame(chosenFrame, chosenPts, nextRppgIndex);
          nextRppgIndex++;
        }
      }

      lastProcessedFrame = f;
      lastProcessedPtsSec = ptsSec;
    };

    const decodeBatch = async (packets: LibavPacket[], flush: boolean) => {
      if (!flush && packets.length === 0) return;
      const decoded = await libav.ff_decode_multi(codecCtx, pkt, frame, packets, flush);
      for (let i = 0; i < decoded.length; i++) {
        const decodedFrame = decoded[i]!;
        await handleDecodedFrame(decodedFrame);
        // Clear reference promptly after advancing lastProcessedFrame to aid GC.
        if (i > 0) {
          (decoded as Array<LibavFrame | undefined>)[i - 1] = undefined;
        }
      }
      decoded.length = 0;
    };

    let packetBatch: LibavPacket[] = [];
    let totalPacketsRead = 0;
    let sawPackets = false;
    while (totalPacketsRead < MAX_TOTAL_DECODE_PACKETS) {
      throwIfAborted(input.signal);
      const [status, packetMap] = await libav.ff_read_frame_multi(fmtCtx, readPkt, {
        limit: MAX_PACKETS_PER_READ_BYTES,
      });
      const chunk = packetMap[videoStream.index];
      if (chunk && chunk.length > 0) {
        sawPackets = true;
        for (const p of chunk) {
          packetBatch.push(p);
          totalPacketsRead++;
          if (packetBatch.length >= DECODE_PACKET_BATCH_SIZE) {
            await decodeBatch(packetBatch, false);
            packetBatch = [];
          }
          if (totalPacketsRead >= MAX_TOTAL_DECODE_PACKETS) break;
        }
      }
      if (status === libav.AVERROR_EOF || (!chunk?.length && status !== -libav.EAGAIN)) {
        break;
      }
    }

    if (!sawPackets) {
      throw new Error("No video packets could be read from the container.");
    }
    if (packetBatch.length > 0) {
      await decodeBatch(packetBatch, false);
      packetBatch = [];
    }
    await decodeBatch([], true);

    if (totalFramesDecoded === 0 || videoWidth <= 0 || videoHeight <= 0) {
      throw new Error("Software video decoder produced zero frames.");
    }

    // Flush any trailing rPPG slot whose timestamp sits right at the end of the file.
    if (rppgConfig && lastProcessedFrame !== null) {
      while (nextRppgIndex < rppgFrameCount) {
        await emitRppgFrame(lastProcessedFrame, lastProcessedPtsSec, nextRppgIndex);
        nextRppgIndex++;
      }
    }
    lastProcessedFrame = null;

    const samples = sampleCandidates
      .filter((entry): entry is { sample: SoftwareDecodedSample; diff: number } => entry !== null)
      .map((entry) => entry.sample);

    return {
      durationSec: rawDurationSec,
      width: videoWidth,
      height: videoHeight,
      hasAudioStreamInContainer,
      samples,
      codecId: videoStream.codec_id,
    };
  } catch (error) {
    if (isAbortError(error)) throw error;
    throw error;
  } finally {
    try {
      if (readPkt) await libav.av_packet_free_js(readPkt);
    } catch {
      // Ignore cleanup errors.
    }
    try {
      if (codecCtx) await libav.ff_free_decoder(codecCtx, pkt, frame);
    } catch {
      // Ignore cleanup errors.
    }
    try {
      if (fmtCtx) await libav.avformat_close_input_js(fmtCtx);
    } catch {
      // Ignore cleanup errors.
    }
    try {
      if (wroteFile) await libav.unlink(virtualName);
    } catch {
      // Ignore cleanup errors.
    }
    try {
      libav.terminate();
    } catch {
      // Ignore cleanup errors.
    }
  }
}
