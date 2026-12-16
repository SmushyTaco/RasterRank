#pragma once
void decodeAvif(Sequence &seq, const Bytes &b) {
  auto dec = avifDecoderCreate();
  check(dec);
  dec->imageSizeLimit = uint32_t(maxPixels);
  dec->imageCountLimit = frameLimit;
  dec->maxThreads = 1;
  check(avifDecoderSetIOMemory(dec, b.data(), b.size()) == AVIF_RESULT_OK &&
            avifDecoderParse(dec) == AVIF_RESULT_OK,
        "Invalid AVIF or pixel limit exceeded");
  auto p = dec->image;
  check(dec->imageCount > 0);
  seq.bound(p->width, p->height, dec->imageCount);
  if (dec->imageCount > 1) {
    require(dec->repetitionCount >= AVIF_REPETITION_COUNT_INFINITE,
            "AVIF loop count unspecified");
    seq.plays = uint32_t(int64_t(dec->repetitionCount) + 1);
  }
  for (int i = 0; i < dec->imageCount; ++i) {
    check(avifDecoderNextImage(dec) == AVIF_RESULT_OK);
    p = dec->image;
    require(p->depth == 8 && !p->transformFlags && !p->exif.size &&
                !p->gainMap && !p->alphaPremultiplied,
            "AVIF depth, transforms or metadata");
    if (p->icc.size) {
      require(p->icc.size <= profileLimit);
      Bytes profile(p->icc.data, p->icc.data + p->icc.size);
      require(!i || profile == seq.icc);
      seq.icc = std::move(profile);
    } else {
      require(seq.icc.empty() &&
                  (p->colorPrimaries == AVIF_COLOR_PRIMARIES_BT709 ||
                   p->colorPrimaries == AVIF_COLOR_PRIMARIES_UNSPECIFIED) &&
                  (p->transferCharacteristics ==
                       AVIF_TRANSFER_CHARACTERISTICS_SRGB ||
                   p->transferCharacteristics ==
                       AVIF_TRANSFER_CHARACTERISTICS_UNSPECIFIED),
              "Non-sRGB AVIF");
    }
    auto &im = seq.add(p->width, p->height);
    avifRGBImage rgb;
    avifRGBImageSetDefaults(&rgb, p);
    rgb.format = AVIF_RGB_FORMAT_RGBA;
    rgb.rowBytes = im.w * 4;
    rgb.pixels = im.data.data();
    check(avifImageYUVToRGB(p, &rgb) == AVIF_RESULT_OK);
    if (dec->imageCount > 1)
      seq.delays.emplace_back(dec->imageTiming.durationInTimescales,
                              dec->imageTiming.timescale);
  }
  avifDecoderDestroy(dec);
}
Bytes encodeAvif(const Sequence &seq, int speed) {
  auto enc = avifEncoderCreate();
  check(enc);
  enc->codecChoice = AVIF_CODEC_CHOICE_AOM;
  enc->maxThreads = 1;
  enc->speed = speed;
  enc->quality = enc->qualityAlpha = AVIF_QUALITY_LOSSLESS;
  uint32_t hz = seq.frequency();
  if (seq.animated()) {
    require(seq.frames.size() > 1 && seq.plays <= uint32_t(INT32_MAX),
            "AVIF loop or frame count cannot be preserved");
    enc->timescale = hz;
    enc->repetitionCount = int(seq.plays) - 1;
  }
  const bool alpha = seq.alpha();
  for (size_t i = 0; i < seq.frames.size(); ++i) {
    auto &im = seq.frames[i];
    auto p = avifImageCreate(im.w, im.h, 8, AVIF_PIXEL_FORMAT_YUV444);
    check(p);
    p->yuvRange = AVIF_RANGE_FULL;
    p->matrixCoefficients = AVIF_MATRIX_COEFFICIENTS_IDENTITY;
    p->colorPrimaries = AVIF_COLOR_PRIMARIES_BT709;
    p->transferCharacteristics = AVIF_TRANSFER_CHARACTERISTICS_SRGB;
    avifRGBImage rgb;
    avifRGBImageSetDefaults(&rgb, p);
    rgb.format = AVIF_RGB_FORMAT_RGBA;
    rgb.rowBytes = im.w * 4;
    rgb.pixels = const_cast<uint8_t *>(im.data.data());
    rgb.ignoreAlpha = !alpha;
    check(avifImageRGBToYUV(p, &rgb) == AVIF_RESULT_OK);

    if (!seq.icc.empty()) {
      p->colorPrimaries = AVIF_COLOR_PRIMARIES_UNSPECIFIED;
      p->transferCharacteristics = AVIF_TRANSFER_CHARACTERISTICS_UNSPECIFIED;
      check(avifImageSetProfileICC(p, seq.icc.data(), seq.icc.size()) ==
            AVIF_RESULT_OK);
    }
    auto result = avifEncoderAddImage(
        enc, p, seq.animated() ? seq.delays[i].ticks(hz) : 1,
        seq.animated() ? AVIF_ADD_IMAGE_FLAG_NONE : AVIF_ADD_IMAGE_FLAG_SINGLE);
    check(result == AVIF_RESULT_OK, avifResultToString(result));
    avifImageDestroy(p);
  }
  avifRWData data = AVIF_DATA_EMPTY;
  auto result = avifEncoderFinish(enc, &data);
  check(result == AVIF_RESULT_OK, avifResultToString(result));
  Bytes out(data.data, data.data + data.size);
  avifRWDataFree(&data);
  avifEncoderDestroy(enc);
  return out;
}
