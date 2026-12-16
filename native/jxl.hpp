#pragma once
const JxlPixelFormat layout{4, JXL_TYPE_UINT8, JXL_NATIVE_ENDIAN, 0};

void decodeJxl(Sequence &seq, const Bytes &b) {
  auto d = JxlDecoderCreate(nullptr);
  check(d);
  check(JxlDecoderSubscribeEvents(
            d, JXL_DEC_BASIC_INFO | JXL_DEC_COLOR_ENCODING | JXL_DEC_FRAME |
                   JXL_DEC_FULL_IMAGE) == JXL_DEC_SUCCESS);
  JxlDecoderSetCoalescing(d, JXL_TRUE);
  JxlDecoderSetInput(d, b.data(), b.size());
  JxlDecoderCloseInput(d);
  JxlBasicInfo info{};
  JxlFrameHeader header{};
  Image im;
  for (;;) {
    auto s = JxlDecoderProcessInput(d);
    if (s == JXL_DEC_SUCCESS)
      break;
    if (s == JXL_DEC_BASIC_INFO) {
      check(JxlDecoderGetBasicInfo(d, &info) == JXL_DEC_SUCCESS);
      require(info.bits_per_sample == 8 && !info.exponent_bits_per_sample &&
                  info.alpha_bits <= 8 && !info.alpha_premultiplied &&
                  info.num_extra_channels == (info.alpha_bits ? 1u : 0u),
              "Unsupported JPEG XL depth or extra channels");
      if (info.have_animation) {
        require(info.animation.tps_numerator &&
                    info.animation.tps_denominator &&
                    !info.animation.have_timecodes,
                "Unsupported JPEG XL clock");
        seq.plays = info.animation.num_loops;
      }
      dimensions(info.xsize, info.ysize);
    } else if (s == JXL_DEC_COLOR_ENCODING) {
      JxlColorEncoding profile{};
      if (JxlDecoderGetColorAsEncodedProfile(d,
                                             JXL_COLOR_PROFILE_TARGET_ORIGINAL,
                                             &profile) == JXL_DEC_SUCCESS) {
        require(profile.transfer_function == JXL_TRANSFER_FUNCTION_SRGB &&
                    profile.white_point == JXL_WHITE_POINT_D65 &&
                    (profile.color_space == JXL_COLOR_SPACE_GRAY ||
                     (profile.color_space == JXL_COLOR_SPACE_RGB &&
                      profile.primaries == JXL_PRIMARIES_SRGB)),
                "Non-sRGB JPEG XL");
      } else {
        size_t size = 0;
        require(info.uses_original_profile &&
                    JxlDecoderGetICCProfileSize(
                        d, JXL_COLOR_PROFILE_TARGET_ORIGINAL, &size) ==
                        JXL_DEC_SUCCESS &&
                    size && size <= profileLimit,
                "Unsupported JPEG XL profile");
        seq.icc.resize(size);
        check(JxlDecoderGetColorAsICCProfile(
                  d, JXL_COLOR_PROFILE_TARGET_ORIGINAL, seq.icc.data(), size) ==
              JXL_DEC_SUCCESS);
      }
    } else if (s == JXL_DEC_FRAME) {
      check(JxlDecoderGetFrameHeader(d, &header) == JXL_DEC_SUCCESS);
    } else if (s == JXL_DEC_NEED_IMAGE_OUT_BUFFER) {
      seq.bound(info.xsize, info.ysize, seq.frames.size() + 1);
      im.init(info.xsize, info.ysize);
      check(JxlDecoderSetImageOutBuffer(d, &layout, im.data.data(),
                                        im.data.size()) == JXL_DEC_SUCCESS);
    } else if (s == JXL_DEC_FULL_IMAGE) {
      check(!im.data.empty());
      seq.frames.push_back(std::move(im));
      if (info.have_animation)
        seq.delays.emplace_back(uint64_t(header.duration) *
                                    info.animation.tps_denominator,
                                info.animation.tps_numerator);
    } else
      throw std::runtime_error("Invalid JPEG XL");
  }
  JxlDecoderDestroy(d);
}
Bytes finishJxl(JxlEncoder *enc) {
  JxlEncoderCloseInput(enc);
  Bytes out(16384);
  size_t used = 0;
  for (;;) {
    auto next = out.data() + used;
    size_t available = out.size() - used;
    auto s = JxlEncoderProcessOutput(enc, &next, &available);
    used = out.size() - available;
    if (s == JXL_ENC_SUCCESS)
      break;
    check(s == JXL_ENC_NEED_MORE_OUTPUT);
    out.resize(out.size() * 2);
  }
  JxlEncoderDestroy(enc);
  out.resize(used);
  return out;
}

Bytes encodeJxl(const Sequence &seq, int preset) {
  const auto &im = seq.first();
  auto enc = JxlEncoderCreate(nullptr);
  check(enc);
  auto ok = [](JxlEncoderStatus status) {
    check(status == JXL_ENC_SUCCESS, "JPEG XL encode failed");
  };
  JxlBasicInfo info;
  JxlEncoderInitBasicInfo(&info);
  info.xsize = im.w;
  info.ysize = im.h;
  info.bits_per_sample = 8;
  info.uses_original_profile = JXL_TRUE;
  { // The input pixel layout always carries an alpha channel.
    info.num_extra_channels = 1;
    info.alpha_bits = 8;
  }

  uint32_t hz = seq.frequency();
  if (seq.animated()) {
    info.have_animation = JXL_TRUE;
    info.animation.tps_numerator = hz;
    info.animation.tps_denominator = 1;
    info.animation.num_loops = seq.plays;
  }
  ok(JxlEncoderSetBasicInfo(enc, &info));
  if (!seq.icc.empty())
    ok(JxlEncoderSetICCProfile(enc, seq.icc.data(), seq.icc.size()));
  else {
    JxlColorEncoding profile;
    JxlColorEncodingSetToSRGB(&profile, JXL_FALSE);
    ok(JxlEncoderSetColorEncoding(enc, &profile));
  }
  auto settings = JxlEncoderFrameSettingsCreate(enc, nullptr);
  check(settings);
  ok(JxlEncoderSetFrameLossless(settings, JXL_TRUE));
  auto option = [&](JxlEncoderFrameSettingId key, int v) {
    ok(JxlEncoderFrameSettingsSetOption(settings, key, v));
  };
  option(JXL_ENC_FRAME_SETTING_EFFORT, preset > 9 ? 7 : preset);
  option(JXL_ENC_FRAME_SETTING_KEEP_INVISIBLE, 1);
  if (preset == 10)
    option(JXL_ENC_FRAME_SETTING_PATCHES, 1);
  if (preset == 11 || preset == 12) {
    option(JXL_ENC_FRAME_SETTING_MODULAR_PREDICTOR, 0);
    option(JXL_ENC_FRAME_SETTING_MODULAR_GROUP_SIZE, 3);
    if (preset == 11)
      option(JXL_ENC_FRAME_SETTING_PALETTE_COLORS, 2500);
  }
  if (preset == 13)
    option(JXL_ENC_FRAME_SETTING_MODULAR_PREDICTOR, 0);

  for (size_t i = 0; i < seq.frames.size(); ++i) {
    if (seq.animated()) {
      JxlFrameHeader header;
      JxlEncoderInitFrameHeader(&header);
      header.duration = seq.delays[i].ticks(hz);
      ok(JxlEncoderSetFrameHeader(settings, &header));
    }
    auto &bytes = seq.frames[i].data;
    ok(JxlEncoderAddImageFrame(settings, &layout, bytes.data(), bytes.size()));
  }
  return finishJxl(enc);
}
// Preserve the original DCT coefficients and JPEG reconstruction metadata.
Bytes transcode(const Bytes &jpeg, int effort) {
  auto enc = JxlEncoderCreate(nullptr);
  check(enc);
  check(JxlEncoderStoreJPEGMetadata(enc, JXL_TRUE) == JXL_ENC_SUCCESS);
  auto settings = JxlEncoderFrameSettingsCreate(enc, nullptr);
  check(settings);
  check(JxlEncoderFrameSettingsSetOption(settings, JXL_ENC_FRAME_SETTING_EFFORT,
                                         effort) == JXL_ENC_SUCCESS);
  require(JxlEncoderAddJPEGFrame(settings, jpeg.data(), jpeg.size()) ==
              JXL_ENC_SUCCESS,
          "JPEG reconstruction unsupported");
  return finishJxl(enc);
}
Bytes reconstruct(const Bytes &xl, size_t limit) {
  auto dec = JxlDecoderCreate(nullptr);
  check(dec);
  check(JxlDecoderSubscribeEvents(
            dec, JXL_DEC_BASIC_INFO | JXL_DEC_JPEG_RECONSTRUCTION |
                     JXL_DEC_FULL_IMAGE) == JXL_DEC_SUCCESS);
  JxlDecoderSetInput(dec, xl.data(), xl.size());
  JxlDecoderCloseInput(dec);
  Bytes jpeg;
  size_t used = 0;
  bool finished = false;
  for (;;) {
    auto s = JxlDecoderProcessInput(dec);
    if (s == JXL_DEC_BASIC_INFO) {
      JxlBasicInfo info{};
      check(JxlDecoderGetBasicInfo(dec, &info) == JXL_DEC_SUCCESS);
      dimensions(info.xsize, info.ysize);
      require(!info.have_animation, "Animated JPEG XL cannot reconstruct JPEG");
    } else if (s == JXL_DEC_JPEG_RECONSTRUCTION ||
               s == JXL_DEC_JPEG_NEED_MORE_OUTPUT) {
      if (!jpeg.empty())
        used = jpeg.size() - JxlDecoderReleaseJPEGBuffer(dec);
      check(jpeg.size() < limit, "JPEG exceeds reconstruction limit");
      jpeg.resize(
          std::min(limit, jpeg.empty() ? size_t(16384) : jpeg.size() * 2));
      check(JxlDecoderSetJPEGBuffer(dec, jpeg.data() + used,
                                    jpeg.size() - used) == JXL_DEC_SUCCESS);
    } else if (s == JXL_DEC_FULL_IMAGE)
      finished = true;
    else if (s == JXL_DEC_SUCCESS)
      break;
    else
      throw Unsupported("No usable JPEG reconstruction data");
  }
  require(finished && !jpeg.empty(), "Missing JPEG reconstruction data");
  jpeg.resize(jpeg.size() - JxlDecoderReleaseJPEGBuffer(dec));
  JxlDecoderDestroy(dec);
  return jpeg;
}
