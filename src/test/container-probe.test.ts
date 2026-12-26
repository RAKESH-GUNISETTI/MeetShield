import { describe, expect, it } from "vitest";

import {
  describeMediaDecodeFailure,
  parseMoovBox,
  probeMp4Container,
  type Mp4ContainerProbe,
} from "@/lib/forensic/container-probe";

function ascii(str: string): Uint8Array {
  return Uint8Array.from(str, (ch) => ch.charCodeAt(0));
}

function u32be(value: number): Uint8Array {
  const buf = new ArrayBuffer(4);
  new DataView(buf).setUint32(0, value >>> 0, false);
  return new Uint8Array(buf);
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function box(type: string, body: Uint8Array): Uint8Array {
  return concatBytes([u32be(8 + body.byteLength), ascii(type), body]);
}

function buildTrackBox(handler: "vide" | "soun", codecFourCC: string): Uint8Array {
  const hdlr = box("hdlr", concatBytes([new Uint8Array(8), ascii(handler), new Uint8Array(12)]));
  const sampleEntry = box(codecFourCC, new Uint8Array(16));
  const stsd = box("stsd", concatBytes([new Uint8Array(4), u32be(1), sampleEntry]));
  const stbl = box("stbl", stsd);
  const minf = box("minf", stbl);
  const mdia = box("mdia", concatBytes([hdlr, minf]));
  return box("trak", mdia);
}

function buildSyntheticMp4(tracks: Uint8Array[], brand = "isom", includeMoov = true): Blob {
  const ftyp = box("ftyp", concatBytes([ascii(brand), u32be(512), ascii("isommp41")]));
  const mdat = box("mdat", new Uint8Array(32));
  const parts = [ftyp, mdat];
  if (includeMoov) {
    parts.push(box("moov", concatBytes(tracks)));
  }
  return new Blob([concatBytes(parts) as BlobPart], { type: "video/mp4" });
}

describe("ISO BMFF container probe and decoder diagnostics", () => {
  it("detects MPEG-4 Part 2 (mp4v) video-only MP4 containers and reports actionable guidance", async () => {
    const file = buildSyntheticMp4([buildTrackBox("vide", "mp4v")]);
    const probe = await probeMp4Container(file);

    expect(probe.isIsoBmff).toBe(true);
    expect(probe.majorBrand).toBe("isom");
    expect(probe.hasMoov).toBe(true);
    expect(probe.hasVideoTrack).toBe(true);
    expect(probe.hasAudioTrack).toBe(false);
    expect(probe.videoCodecs).toEqual(["mp4v"]);

    const message = describeMediaDecodeFailure({
      mediaErrorCode: 4,
      mediaErrorMessage: "FFmpegDemuxer: no supported streams",
      probe,
      fallbackMessage: "Browser media decoder reported an error",
    });

    expect(message).toContain("MPEG-4 Part 2 (mp4v)");
    expect(message).toContain("libx264");
    expect(message).toContain("MEDIA_ERR_SRC_NOT_SUPPORTED (4)");
    expect(message).toContain("FFmpegDemuxer: no supported streams");
  });

  it("parses H.264 video + AAC audio tracks inside a moov box", () => {
    const moovBody = concatBytes([buildTrackBox("vide", "avc1"), buildTrackBox("soun", "mp4a")]);
    const parsed = parseMoovBox(moovBody);
    expect(parsed).toEqual({
      hasVideoTrack: true,
      hasAudioTrack: true,
      videoCodecs: ["avc1"],
      audioCodecs: ["mp4a"],
    });
  });

  it("reports missing moov atoms cleanly", async () => {
    const file = buildSyntheticMp4([], "isom", false);
    const probe = await probeMp4Container(file);
    expect(probe.isIsoBmff).toBe(true);
    expect(probe.hasMoov).toBe(false);

    const msg = describeMediaDecodeFailure({
      mediaErrorCode: 4,
      probe,
      fallbackMessage: "Decoder error",
    });
    expect(msg).toContain("moov atom");
  });

  it("distinguishes audio-only MP4/MOV files", async () => {
    const file = buildSyntheticMp4([buildTrackBox("soun", "mp4a")]);
    const probe = await probeMp4Container(file);
    const msg = describeMediaDecodeFailure({
      mediaErrorCode: 4,
      probe,
      fallbackMessage: "Decoder error",
    });
    expect(msg).toContain("audio only");
    expect(msg).toContain("AAC / MPEG-4 Audio (mp4a)");
  });

  it("handles DRM/encrypted video codecs without leaking transcode claims", () => {
    const probe: Mp4ContainerProbe = {
      isIsoBmff: true,
      majorBrand: "isom",
      hasMoov: true,
      hasVideoTrack: true,
      hasAudioTrack: false,
      videoCodecs: ["encv"],
      audioCodecs: [],
      truncated: false,
      probeError: null,
    };
    const msg = describeMediaDecodeFailure({
      mediaErrorCode: 3,
      probe,
      fallbackMessage: "Decoder error",
    });
    expect(msg).toContain("Encrypted/DRM-protected");
    expect(msg).toContain("MEDIA_ERR_DECODE (3)");
  });

  it("handles truncated or non-ISOBMFF payloads safely", async () => {
    const tiny = new Blob([new Uint8Array([0, 1, 2])]);
    const tinyProbe = await probeMp4Container(tiny);
    expect(tinyProbe.isIsoBmff).toBe(false);
    expect(tinyProbe.truncated).toBe(true);

    const garbage = new Blob([ascii("NOT_A_VALID_MP4_CONTAINER_HEADER") as BlobPart]);
    const garbageProbe = await probeMp4Container(garbage);
    expect(garbageProbe.isIsoBmff).toBe(false);

    expect(
      describeMediaDecodeFailure({
        mediaErrorCode: 3,
        probe: garbageProbe,
        fallbackMessage: "Browser media decoder reported an error",
      }),
    ).toContain("MEDIA_ERR_DECODE (3)");
  });
});
