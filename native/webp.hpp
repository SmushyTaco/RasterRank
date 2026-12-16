#pragma once
void readWebpFrame(Image &im, const Bytes &b) {
  WebPBitstreamFeatures f{};
  check(WebPGetFeatures(b.data(), b.size(), &f) == VP8_STATUS_OK);
  require(!f.has_animation, "Animated WebP");
  im.init(f.width, f.height);
  check(WebPDecodeRGBAInto(b.data(), b.size(), im.data.data(), im.data.size(),
                           im.w * 4) != nullptr);
}
Bytes encodeWebp(const Image &im, int level) {
  WebPConfig cfg;
  WebPPicture pic;
  check(WebPConfigInit(&cfg) && WebPConfigLosslessPreset(&cfg, level) &&
        WebPPictureInit(&pic));
  cfg.exact = 1;
  pic.use_argb = 1;
  pic.width = im.w;
  pic.height = im.h;
  WebPMemoryWriter buf;
  WebPMemoryWriterInit(&buf);
  pic.writer = WebPMemoryWrite;
  pic.custom_ptr = &buf;
  check(WebPPictureImportRGBA(&pic, im.data.data(), im.w * 4) &&
            WebPEncode(&cfg, &pic),
        "WebP encode failed");
  Bytes out(buf.mem, buf.mem + buf.size);
  WebPPictureFree(&pic);
  WebPMemoryWriterClear(&buf);
  return out;
}

void decodeWebp(Sequence &seq, const Bytes &bytes) {
  WebPData input{bytes.data(), bytes.size()};
  auto demux = WebPDemux(&input);
  check(demux, "Bad WebP");
  auto flags = WebPDemuxGetI(demux, WEBP_FF_FORMAT_FLAGS);
  require(!(flags & EXIF_FLAG), "WebP with EXIF");
  if (flags & ICCP_FLAG) {
    WebPChunkIterator it{};
    check(WebPDemuxGetChunk(demux, "ICCP", 1, &it));
    require(it.chunk.size && it.chunk.size <= profileLimit);
    seq.icc.assign(it.chunk.bytes, it.chunk.bytes + it.chunk.size);
    WebPDemuxReleaseChunkIterator(&it);
  }
  if (!(flags & ANIMATION_FLAG)) {
    readWebpFrame(seq.frames.emplace_back(), bytes);
    WebPDemuxDelete(demux);
    return;
  }
  auto w = WebPDemuxGetI(demux, WEBP_FF_CANVAS_WIDTH),
       h = WebPDemuxGetI(demux, WEBP_FF_CANVAS_HEIGHT);
  auto count = WebPDemuxGetI(demux, WEBP_FF_FRAME_COUNT);
  seq.bound(w, h, count);
  seq.plays = WebPDemuxGetI(demux, WEBP_FF_LOOP_COUNT);
  WebPDemuxDelete(demux);
  WebPAnimDecoderOptions options;
  check(WebPAnimDecoderOptionsInit(&options));
  options.color_mode = MODE_RGBA;
  auto decoder = WebPAnimDecoderNew(&input, &options);
  check(decoder);
  int start = 0;
  while (WebPAnimDecoderHasMoreFrames(decoder)) {
    int end = 0;
    uint8_t *pixels = nullptr;
    check(WebPAnimDecoderGetNext(decoder, &pixels, &end) && end >= start,
          "Invalid WebP timestamp");
    auto &frame = seq.add(w, h);
    std::memcpy(frame.data.data(), pixels, frame.data.size());
    seq.delays.emplace_back(end - start, 1000);
    start = end;
  }
  check(seq.frames.size() == count);
  WebPAnimDecoderDelete(decoder);
}
// Mux complete, independently compressed frames. Do not let a delta encoder
// discard hidden RGB, coalesce identical frames or change their timestamps.
Bytes encodeWebpSequence(const Sequence &seq, int level) {
  if (!seq.animated() && seq.icc.empty())
    return encodeWebp(seq.first(), level);
  auto mux = WebPMuxNew();
  check(mux);
  if (!seq.icc.empty()) {
    WebPData profile{seq.icc.data(), seq.icc.size()};
    check(WebPMuxSetChunk(mux, "ICCP", &profile, 1) == WEBP_MUX_OK);
  }
  if (seq.animated()) {
    require(seq.plays <= 65535 && seq.frames.size() > 1,
            "WebP loop or frame count cannot be preserved");
    WebPMuxAnimParams params{0, int(seq.plays)};
    check(WebPMuxSetAnimationParams(mux, &params) == WEBP_MUX_OK);
  }
  uint64_t total = 0;
  for (size_t i = 0; i < seq.frames.size(); ++i) {
    auto bytes = encodeWebp(seq.frames[i], level);
    WebPData data{bytes.data(), bytes.size()};
    if (!seq.animated()) {
      check(WebPMuxSetImage(mux, &data, 1) == WEBP_MUX_OK);
      continue;
    }
    auto delay = seq.delays[i];
    auto ms = delay.n ? delay.ticks(1000) : 0;
    total += ms;
    require(ms < 16777216 && total <= INT32_MAX, "WebP duration overflow");
    WebPMuxFrameInfo frame{};
    frame.id = WEBP_CHUNK_ANMF;
    frame.bitstream = data;
    frame.duration = int(ms);
    frame.blend_method = WEBP_MUX_NO_BLEND;
    check(WebPMuxPushFrame(mux, &frame, 1) == WEBP_MUX_OK);
  }
  WebPData result{};
  check(WebPMuxAssemble(mux, &result) == WEBP_MUX_OK);
  Bytes out(result.bytes, result.bytes + result.size);
  WebPDataClear(&result);
  WebPMuxDelete(mux);
  return out;
}
