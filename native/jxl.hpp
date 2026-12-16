#pragma once
// The public libjxl ABI supplies integer buffers through 16 bits. For
// 17–24-bit integers use its normalized float bridge and check both directions.
JxlPixelFormat layoutFor(const Precision &p) {
  p.validate();
  require(p.exponent || p.bits <= 24, "JPEG XL integer depth exceeds 24 bits");
  auto type = p.exponent ? (p.bits == 16 ? JXL_TYPE_FLOAT16 : JXL_TYPE_FLOAT)
                         : (p.bits <= 8    ? JXL_TYPE_UINT8
                            : p.bits <= 16 ? JXL_TYPE_UINT16
                                           : JXL_TYPE_FLOAT);
  return {4, type, JXL_NATIVE_ENDIAN, 0};
}
uint32_t recoverCode(float f, uint32_t peak) {
  require(std::isfinite(f) && f >= 0 && f <= 1,
          "Invalid normalized integer sample");
  return uint32_t(std::round(double(f) * peak));
}
float defaultIntensity(uint32_t transfer) {
  return transfer == 16 ? 10000.0f : transfer == 18 ? 1000.0f : 255.0f;
}
const JxlBitDepth nativeCodes{JXL_BIT_DEPTH_FROM_CODESTREAM, 0, 0};

// Only a stream rejected by the decoder is a recoverable group trial.
struct InvalidJxlStream : std::runtime_error {
  InvalidJxlStream() : std::runtime_error("Invalid JPEG XL") {}
};

void decodeJxl(Sequence &seq, const Bytes &b) {
  // Rejected group trials also leave through an exception.
  std::unique_ptr<JxlDecoder, decltype(&JxlDecoderDestroy)> decoder(
      JxlDecoderCreate(nullptr), &JxlDecoderDestroy);
  auto d = decoder.get();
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
  bool mixedInteger = false;
  std::vector<float> mixed;
  for (;;) {
    auto s = JxlDecoderProcessInput(d);
    if (s == JXL_DEC_SUCCESS)
      break;
    if (s == JXL_DEC_BASIC_INFO) {
      check(JxlDecoderGetBasicInfo(d, &info) == JXL_DEC_SUCCESS);
      seq.precision = {info.bits_per_sample, info.exponent_bits_per_sample};
      layoutFor(seq.precision);
      require(!info.alpha_premultiplied &&
                  info.num_extra_channels == (info.alpha_bits ? 1u : 0u),
              "Unsupported JPEG XL extra channels");
      if (info.alpha_bits) {
        Precision alpha{info.alpha_bits, info.alpha_exponent_bits};
        layoutFor(alpha);
        require(bool(alpha.exponent) == bool(seq.precision.exponent),
                "Mixed integer and floating-point JPEG XL");
        if (alpha.exponent) {
          if (alpha.bits > seq.precision.bits)
            seq.precision = alpha;
        } else if (alpha.bits != seq.precision.bits) {
          // Unsigned samples of n bits have denominator 2^n-1. A common
          // multiple of both bit depths represents each channel exactly.
          mixedInteger = true;
          auto bits = std::lcm(info.bits_per_sample, alpha.bits);
          if (bits <= 24)
            seq.precision.bits = bits;
        }
      }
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
        require(profile.white_point == JXL_WHITE_POINT_D65 &&
                    (profile.color_space == JXL_COLOR_SPACE_GRAY ||
                     profile.color_space == JXL_COLOR_SPACE_RGB),
                "Unsupported JPEG XL color model");
        seq.color.transfer = uint32_t(profile.transfer_function);
        if (profile.color_space == JXL_COLOR_SPACE_RGB) {
          require(profile.primaries == JXL_PRIMARIES_SRGB ||
                      profile.primaries == JXL_PRIMARIES_2100 ||
                      profile.primaries == JXL_PRIMARIES_P3,
                  "Custom JPEG XL primaries");
          seq.color.primaries = profile.primaries == JXL_PRIMARIES_P3
                                    ? 12
                                    : uint32_t(profile.primaries);
        }
        seq.color.validate();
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
      if (info.intensity_target != defaultIntensity(seq.color.transfer) ||
          info.min_nits != 0 || info.relative_to_max_display ||
          info.linear_below != 0) {
        seq.color.intensity = floatBits(info.intensity_target);
        seq.color.minimum = floatBits(info.min_nits);
        seq.color.relative = uint32_t(info.relative_to_max_display);
        seq.color.linear = floatBits(info.linear_below);
      }
    } else if (s == JXL_DEC_FRAME) {
      check(JxlDecoderGetFrameHeader(d, &header) == JXL_DEC_SUCCESS);
    } else if (s == JXL_DEC_NEED_IMAGE_OUT_BUFFER) {
      seq.bound(info.xsize, info.ysize, seq.frames.size() + 1);
      im.init(info.xsize, info.ysize, seq.precision);
      auto layout = layoutFor(seq.precision);
      if (mixedInteger) {
        check(uint64_t(info.xsize) * info.ysize <= maxRawBytes / 16,
              "Mixed-depth decode byte limit exceeded");
        layout.data_type = JXL_TYPE_FLOAT;
        mixed.resize(size_t(info.xsize) * info.ysize * 4);
        check(JxlDecoderSetImageOutBuffer(d, &layout, mixed.data(),
                                          mixed.size() * sizeof(float)) ==
              JXL_DEC_SUCCESS);
      } else {
        check(JxlDecoderSetImageOutBuffer(d, &layout, im.data.data(),
                                          im.data.size()) == JXL_DEC_SUCCESS);
        if (!seq.precision.exponent && seq.precision.bits <= 16)
          check(JxlDecoderSetImageOutBitDepth(d, &nativeCodes) ==
                JXL_DEC_SUCCESS);
      }
    } else if (s == JXL_DEC_FULL_IMAGE) {
      if (mixedInteger) {
        const auto peak = seq.precision.peak(), size = seq.precision.bytes();
        for (size_t i = 0; i < mixed.size(); ++i) {
          auto bits = i % 4 == 3 ? info.alpha_bits : info.bits_per_sample;
          auto original = (1u << bits) - 1,
               code = recoverCode(mixed[i], original);
          require(uint64_t(code) * peak % original == 0,
                  "No exact common JPEG XL sample precision");
          put(im.data.data() + i * size, size, scaled(code, original, peak));
        }
      } else if (!seq.precision.exponent && seq.precision.bits > 16) {
        for (size_t off = 0; off < im.data.size(); off += 4) {
          auto p = im.data.data() + off;
          put(p, 4, recoverCode(bitsFloat(sample(p, 4)), seq.precision.peak()));
        }
      }
      check(!im.data.empty());
      seq.frames.push_back(std::move(im));
      if (info.have_animation)
        seq.delays.emplace_back(uint64_t(header.duration) *
                                    info.animation.tps_denominator,
                                info.animation.tps_numerator);
    } else if (s == JXL_DEC_ERROR || s == JXL_DEC_NEED_MORE_INPUT) {
      throw InvalidJxlStream();
    } else {
      throw std::runtime_error("Unexpected JPEG XL decoder status");
    }
  }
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

// Without explicit options the maximum preset keeps its 512-pixel groups.
struct JxlGroupOptions {
  int size = 2;
  int predictor = 0;
  int patches = -1;
  int palette = 2500;
};

Bytes encodeJxl(const Sequence &seq, int preset, JxlGroupOptions group) {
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
  auto layout = layoutFor(seq.precision);
  require(!seq.color.lights() && (seq.icc.empty() || seq.color.srgb()),
          "Incompatible JPEG XL color metadata");
  if (seq.precision.bits > 16 || seq.precision.exponent ||
      seq.frames.size() > 256)
    ok(JxlEncoderSetCodestreamLevel(enc, 10));
  info.bits_per_sample = seq.precision.bits;
  info.exponent_bits_per_sample = seq.precision.exponent;
  if (seq.color.tone()) {
    info.intensity_target = bitsFloat(seq.color.intensity);
    info.min_nits = bitsFloat(seq.color.minimum);
    info.linear_below = bitsFloat(seq.color.linear);
    info.relative_to_max_display = seq.color.relative;
  }
  info.uses_original_profile = JXL_TRUE;
  { // The input pixel layout always carries an alpha channel.
    info.num_extra_channels = 1;
    info.alpha_bits = info.bits_per_sample;
    info.alpha_exponent_bits = info.exponent_bits_per_sample;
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
    profile.primaries = seq.color.primaries == 12
                            ? JXL_PRIMARIES_P3
                            : JxlPrimaries(seq.color.primaries);
    profile.transfer_function = JxlTransferFunction(seq.color.transfer);
    ok(JxlEncoderSetColorEncoding(enc, &profile));
  }
  auto settings = JxlEncoderFrameSettingsCreate(enc, nullptr);
  check(settings);
  ok(JxlEncoderSetFrameLossless(settings, JXL_TRUE));
  if (!seq.precision.exponent && seq.precision.bits <= 16)
    ok(JxlEncoderSetFrameBitDepth(settings, &nativeCodes));
  auto option = [&](JxlEncoderFrameSettingId key, int v) {
    ok(JxlEncoderFrameSettingsSetOption(settings, key, v));
  };
  int effort = preset > 9 ? 7 : preset;
  // The fast float32 path in libjxl may fail at sign transitions.
  option(JXL_ENC_FRAME_SETTING_EFFORT,
         seq.precision.bits == 32 ? std::max(5, effort) : effort);
  option(JXL_ENC_FRAME_SETTING_KEEP_INVISIBLE, 1);
  if (preset == 10)
    option(JXL_ENC_FRAME_SETTING_PATCHES, 1);
  if (preset == 11) {
    // libjxl indexes 128 through 1024 pixels from zero. Leave automatic
    // predictor and patch choices unset so libjxl can decide per image.
    check(group.size >= 0 && group.size <= 3, "Invalid JPEG XL group size");
    check(group.predictor >= -1 && group.predictor <= 15,
          "Invalid JPEG XL predictor");
    check(group.palette == -1 || (group.palette >= 2 && group.palette <= 70913),
          "Invalid JPEG XL palette limit");
    check(group.patches >= -1 && group.patches <= 1, "Invalid JPEG XL patches");
    option(JXL_ENC_FRAME_SETTING_MODULAR_GROUP_SIZE, group.size);
    if (group.predictor != -1)
      option(JXL_ENC_FRAME_SETTING_MODULAR_PREDICTOR, group.predictor);
    if (group.patches != -1)
      option(JXL_ENC_FRAME_SETTING_PATCHES, group.patches);
    if (group.palette != -1)
      option(JXL_ENC_FRAME_SETTING_PALETTE_COLORS, group.palette);
  }
  // A 32-bit float uses every bit of a modular code. A color transform
  // across opposite signs can exceed the intermediate signed range.
  if (seq.precision.bits == 32) {
    option(JXL_ENC_FRAME_SETTING_MODULAR_COLOR_SPACE, 0);
    option(JXL_ENC_FRAME_SETTING_PALETTE_COLORS, 0);
    option(JXL_ENC_FRAME_SETTING_MODULAR_PREDICTOR, 0);
  }

  for (size_t i = 0; i < seq.frames.size(); ++i) {
    if (seq.animated()) {
      JxlFrameHeader header;
      JxlEncoderInitFrameHeader(&header);
      header.duration = seq.delays[i].ticks(hz);
      ok(JxlEncoderSetFrameHeader(settings, &header));
    }
    auto &bytes = seq.frames[i].data;
    if (!seq.precision.exponent && seq.precision.bits > 16) {
      Bytes packed(bytes.size());
      auto peak = seq.precision.peak();
      for (size_t off = 0; off < bytes.size(); off += 4) {
        auto code = sample(bytes.data() + off, 4);
        auto value = float(double(code) / peak);
        require(recoverCode(value, peak) == code,
                "Integer cannot be transmitted exactly");
        put(packed.data() + off, 4, floatBits(value));
      }
      ok(JxlEncoderAddImageFrame(settings, &layout, packed.data(),
                                 packed.size()));
    } else
      ok(JxlEncoderAddImageFrame(settings, &layout, bytes.data(),
                                 bytes.size()));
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
