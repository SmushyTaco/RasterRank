#pragma once
void pngWrite(png_structp png, png_bytep block, png_size_t size) {
  auto &dest = *static_cast<Bytes *>(png_get_io_ptr(png));
  dest.insert(dest.end(), block, block + size);
}
Bytes encodePng(const Image &im, int setting, bool forceAlpha = false) {
  Bytes out;
  auto png =
      png_create_write_struct(PNG_LIBPNG_VER_STRING, nullptr, nullptr, nullptr);
  check(png);
  auto info = png_create_info_struct(png);
  check(info);
  if (setjmp(png_jmpbuf(png))) {
    png_destroy_write_struct(&png, &info);
    throw std::runtime_error("PNG encoding failed");
  }
  png_set_write_fn(png, &out, pngWrite, nullptr);
  bool alpha = forceAlpha || im.alpha();
  png_set_IHDR(png, info, im.w, im.h, im.precision.bits,
               alpha ? PNG_COLOR_TYPE_RGBA : PNG_COLOR_TYPE_RGB,
               PNG_INTERLACE_NONE, 0, 0);
  png_set_compression_level(png, setting == 0 ? 2 : setting == 1 ? 6 : 9);
  if (setting >= 3)
    png_set_filter(png, 0,
                   setting == 3   ? PNG_FILTER_NONE
                   : setting == 4 ? PNG_FILTER_SUB
                                  : PNG_FILTER_UP);
  png_write_info(png, info);
  if (im.precision.bits == 16)
    png_set_swap(png);
  if (!alpha)
    png_set_filler(png, 0, PNG_FILLER_AFTER);
  for (uint32_t y = 0; y < im.h; y++)
    png_write_row(png, im.data.data() + size_t(y) * im.w * im.stride());
  png_write_end(png, nullptr);
  png_destroy_write_struct(&png, &info);
  return out;
}
struct PngInput {
  const uint8_t *p;
  size_t remaining;
};
void readChunk(png_structp png, png_bytep out, size_t length) {
  auto &in = *static_cast<PngInput *>(png_get_io_ptr(png));
  if (length > in.remaining)
    png_error(png, "Short PNG scanline stream");
  std::memcpy(out, in.p, length);
  in.p += length;
  in.remaining -= length;
}
// Use the low-level API: the simplified 16-bit reader applies gamma conversion
// and premultiplication, which would change both samples and invisible RGB.
void readPngFrame(Image &im, const Bytes &bytes) {
  PngInput in{bytes.data(), bytes.size()};
  auto png =
      png_create_read_struct(PNG_LIBPNG_VER_STRING, nullptr, nullptr, nullptr);
  check(png);
  auto info = png_create_info_struct(png);
  check(info);
  if (setjmp(png_jmpbuf(png))) {
    png_destroy_read_struct(&png, &info, nullptr);
    throw std::runtime_error("PNG decode failed");
  }
  png_set_read_fn(png, &in, readChunk);
  png_read_info(png, info);
  auto type = png_get_color_type(png, info);
  unsigned bits = png_get_bit_depth(png, info);
  im.init(png_get_image_width(png, info), png_get_image_height(png, info),
          {bits == 16 ? 16u : 8u, 0});
  if (type == PNG_COLOR_TYPE_PALETTE)
    png_set_palette_to_rgb(png);
  if (type == PNG_COLOR_TYPE_GRAY && bits < 8)
    png_set_expand_gray_1_2_4_to_8(png);
  if (png_get_valid(png, info, PNG_INFO_tRNS))
    png_set_tRNS_to_alpha(png);
  else if (!(type & PNG_COLOR_MASK_ALPHA))
    png_set_add_alpha(png, im.precision.peak(), PNG_FILLER_AFTER);
  if (!(type & PNG_COLOR_MASK_COLOR))
    png_set_gray_to_rgb(png);
  if (bits == 16)
    png_set_swap(png);
  auto passes = png_set_interlace_handling(png);
  png_read_update_info(png, info);
  size_t stride = size_t(im.w) * im.stride();
  check(png_get_rowbytes(png, info) == stride, "PNG layout mismatch");
  for (int pass = 0; pass < passes; ++pass)
    for (unsigned y = 0; y < im.h; ++y)
      png_read_row(png, im.data.data() + stride * y, nullptr);
  png_read_end(png, info);
  png_destroy_read_struct(&png, &info, nullptr);
}
// Accept an sBIT interpretation only if every stored sample is reproduced by
// exact expansion. Arbitrary nonzero low bits must never disappear on import.
bool exactSignificance(const Image &image, const Precision &target) {
  unsigned size = image.precision.bytes();
  for (size_t off = 0; off < image.data.size(); off += size) {
    uint32_t v = sample(image.data.data() + off, size);
    uint32_t upper = v >> (image.precision.bits - target.bits);
    if (scaled(upper, target.peak(), image.precision.peak()) != v)
      return false;
  }
  return true;
}
void rescale(Image &image, Precision target) {
  const auto src = image.precision;
  if (src.bits == target.bits)
    return;
  Bytes pixels(size_t(image.w) * image.h * 4 * target.bytes());
  for (size_t from = 0, to = 0; from < image.data.size();
       from += src.bytes(), to += target.bytes()) {
    uint32_t code = sample(image.data.data() + from, src.bytes());
    put(pixels.data() + to, target.bytes(),
        scaled(code, src.peak(), target.peak()));
  }
  image.data.swap(pixels);
  image.precision = target;
}

// libpng handles scanlines and filtering. APNG control chunks wrap ordinary
// IDAT streams.
void chunk(Bytes &dest, const char *type, const uint8_t *data, size_t size) {
  check(size <= INT32_MAX);
  append32(dest, uint32_t(size));
  auto start = dest.size();
  dest.insert(dest.end(), type, type + 4);
  if (size)
    dest.insert(dest.end(), data, data + size);
  append32(dest, uint32_t(crc32(0, dest.data() + start, unsigned(size) + 4)));
}
void chunk(Bytes &dest, const char *type, const Bytes &bytes) {
  chunk(dest, type, bytes.data(), bytes.size());
}
void pngProfile(Bytes &out, const Bytes &icc) {
  if (icc.empty())
    return;
  Bytes profile = {'R', 'G', 'B', 0, 0};
  auto size = compressBound(uLong(icc.size()));
  profile.resize(5 + size);
  check(compress2(profile.data() + 5, &size, icc.data(), uLong(icc.size()),
                  9) == Z_OK);
  profile.resize(size + 5);
  chunk(out, "iCCP", profile);
}
Bytes encodePngSequence(const Sequence &seq, int setting) {
  require(!seq.precision.exponent && seq.precision.bits <= 16,
          "PNG requires unsigned samples up to 16 bits");
  const Precision storage{seq.precision.bits <= 8 ? 8u : 16u, 0};
  if (storage.bits == seq.precision.bits && seq.color.srgb() &&
      seq.masteringDisplay.empty() && !seq.color.lights() && !seq.animated() &&
      seq.icc.empty())
    return encodePng(seq.first(), setting);
  Bytes out;
  uint32_t index = 0;
  const size_t extra = seq.poster.data.empty() ? 0 : 1;
  for (size_t i = 0; i < seq.frames.size() + extra; ++i) {
    auto &im = i < extra ? seq.poster : seq.frames[i - extra];
    Image expanded;
    if (storage.bits != im.precision.bits) {
      expanded = im;
      rescale(expanded, storage);
    }
    auto png = encodePng(expanded.data.empty() ? im : expanded, setting,
                         seq.animated());
    if (!i) {
      out.insert(out.end(), png.begin(), png.begin() + 33);
      if (!seq.color.srgb())
        chunk(out, "cICP",
              Bytes{uint8_t(seq.color.primaries), uint8_t(seq.color.transfer),
                    0, 1});
      if (!seq.masteringDisplay.empty())
        chunk(out, "mDCv", seq.masteringDisplay);
      if (seq.color.lights()) {
        Bytes light;
        append32(light, seq.color.maxCLL);
        append32(light, seq.color.maxFALL);
        chunk(out, "cLLi", light);
      }
      if (storage.bits != seq.precision.bits)
        chunk(out, "sBIT",
              Bytes(png[25] == PNG_COLOR_TYPE_RGBA ? 4 : 3,
                    uint8_t(seq.precision.bits)));
      pngProfile(out, seq.icc);
      if (seq.animated()) {
        Bytes act;
        append32(act, uint32_t(seq.frames.size()));
        append32(act, seq.plays);
        chunk(out, "acTL", act);
      }
    }
    if (seq.animated() && i >= extra) {
      auto delay = seq.delays[i - extra];
      require(delay.n <= 65535 && delay.d <= 65535,
              "Delay is not representable in APNG");
      Bytes fc;
      append32(fc, index++);
      append32(fc, im.w);
      append32(fc, im.h);
      append32(fc, 0);
      append32(fc, 0);
      append32(fc, (delay.n << 16) | delay.d);
      fc.push_back(0);
      fc.push_back(0);
      chunk(out, "fcTL", fc);
    }
    for (size_t off = 33; off + 12 <= png.size();) {
      auto p = png.data() + off;
      auto size = word(p);
      check(size <= png.size() - off - 12);
      if (!std::memcmp(p + 4, "IDAT", 4)) {
        if (!i)
          chunk(out, "IDAT", p + 8, size);
        else {
          Bytes fd;
          append32(fd, index++);
          fd.insert(fd.end(), p + 8, p + 8 + size);
          chunk(out, "fdAT", fd);
        }
      }
      off += size + 12;
    }
  }
  chunk(out, "IEND", {});
  return out;
}
// Source-over in straight alpha. Keep source RGB under zero alpha for SOURCE
// frames.
void over(uint8_t *dst, const uint8_t *src, const Precision &precision) {
  auto size = precision.bytes();
  uint64_t peak = precision.peak();
  uint64_t sa = sample(src + 3 * size, size), da = sample(dst + 3 * size, size);
  if (!sa)
    return;
  if (sa == peak || !da) {
    std::memcpy(dst, src, 4 * size);
    return;
  }
  uint64_t w = peak * sa, v = (peak - sa) * da, a = w + v;
  for (unsigned c = 0; c < 3 * size; c += size)
    put(dst + c, size,
        uint32_t(
            (sample(src + c, size) * w + sample(dst + c, size) * v + a / 2) /
            a));
  put(dst + 3 * size, size, uint32_t((a + peak / 2) / peak));
}
void decodePng(Sequence &seq, const Bytes &data) {
  check(data.size() >= 33 && word(data.data() + 8) == 13 &&
        !std::memcmp(data.data() + 12, "IHDR", 4));
  const auto w = word(data.data() + 16), h = word(data.data() + 20);
  dimensions(w, h);
  seq.precision.bits = data[24] == 16 ? 16 : 8;
  const auto stride = 4 * seq.precision.bytes();
  uint32_t significant = 0;
  bool tagged = false, legacy = false;
  Color fallback;
  Bytes common, compressed;
  Image canvas;
  uint32_t count = 0, index = 0, x = 0, y = 0, width = w, height = h;
  int dispose = 0, blend = 0;
  bool seenIDAT = false, control = false, ended = false, poster = false;
  auto finish = [&]() {
    check(!compressed.empty(), "Missing PNG frame data");
    Bytes png(data.begin(), data.begin() + 8), header;
    append32(header, width);
    append32(header, height);
    header.insert(header.end(), data.begin() + 24, data.begin() + 29);
    chunk(png, "IHDR", header);
    png.insert(png.end(), common.begin(), common.end());
    png.insert(png.end(), compressed.begin(), compressed.end());
    chunk(png, "IEND", {});
    compressed.clear();
    Image patch;
    readPngFrame(patch, png);
    if (!count) {
      seq.frames.push_back(std::move(patch));
      return;
    }
    if (!control) {
      // This IDAT is shown only by readers without APNG support.
      seq.bound(w, h, size_t(count) + 1);
      poster = true;
      canvas = std::move(patch);
      return;
    }
    Bytes previous;
    if (poster) {
      previous.swap(canvas.data);
      canvas.init(w, h, seq.precision);
    }
    if (dispose == 2 && !poster)
      previous = canvas.data;
    for (uint32_t row = 0; row < height; ++row) {
      auto dst = canvas.data.data() + stride * (size_t(y + row) * w + x);
      auto src = patch.data.data() + stride * size_t(row) * width;
      if (!blend)
        std::memcpy(dst, src, width * stride);
      else
        for (uint32_t col = 0; col < width; ++col)
          over(dst + col * stride, src + col * stride, seq.precision);
    }
    if (poster) {
      if (previous != canvas.data)
        seq.poster = Image{w, h, std::move(previous), seq.precision};
      if (dispose == 2)
        previous.assign(canvas.data.size(), 0);
      poster = false;
    }
    seq.frames.push_back(canvas);
    if (dispose == 2)
      canvas.data.swap(previous);
    if (dispose == 1)
      for (uint32_t row = 0; row < height; ++row)
        std::memset(canvas.data.data() + stride * (size_t(y + row) * w + x), 0,
                    width * stride);
  };
  for (size_t off = 8; off + 12 <= data.size();) {
    auto c = data.data() + off;
    const auto len = word(c);
    auto p = c + 8;
    check(len <= data.size() - off - 12 &&
              word(p + len) == crc32(0, c + 4, len + 4),
          "Bad PNG chunk");
    string type(reinterpret_cast<const char *>(c + 4), 4);
    off += 12 + len;
    if (type == "IHDR") {
      check(off == 33);
      continue;
    }
    if (type == "acTL") {
      check(len == 8 && !count && !seenIDAT && word(p));
      count = word(p);
      seq.bound(w, h, count);
      seq.plays = word(p + 4);
      canvas.init(w, h, seq.precision);
    } else if (type == "fcTL") {
      check(len == 26 && count && word(p) == index++ &&
            seq.delays.size() < count);
      if (control || seenIDAT)
        finish();
      width = word(p + 4);
      height = word(p + 8);
      x = word(p + 12);
      y = word(p + 16);
      check(width && height && width <= w && height <= h && x <= w - width &&
            y <= h - height);
      check(seenIDAT || (width == w && height == h));
      auto duration = word(p + 20);
      uint32_t den = duration & 65535;
      seq.delays.emplace_back(duration >> 16, den ? den : 100);
      dispose = p[24];
      blend = p[25];
      check(dispose <= 2 && blend <= 1);
      control = true;
    } else if (type == "IDAT") {
      check(!control ||
            (seq.delays.size() == 1 && seq.frames.empty() && !poster));
      seenIDAT = true;
      chunk(compressed, "IDAT", p, len);
    } else if (type == "fdAT") {
      check(seenIDAT && control && len >= 4 && word(p) == index++ &&
            (poster || !seq.frames.empty()));
      chunk(compressed, "IDAT", p + 4, len - 4);
    } else if (type == "iCCP") {
      check(!seenIDAT && seq.icc.empty());
      auto start = std::find(p, p + len, 0);
      check(p + len - start > 2 && start[1] == 0);
      uLongf size = profileLimit;
      seq.icc.resize(size);
      require(uncompress(seq.icc.data(), &size, start + 2,
                         uLong(p + len - start - 2)) == Z_OK &&
                  size,
              "Invalid PNG profile");
      seq.icc.resize(size);
    } else if (type == "IEND") {
      require(!count || control, "Missing APNG control frames");
      check(!len && seenIDAT);
      finish();
      ended = true;
      break;
    } else if (type == "sBIT") {
      check(!seenIDAT && len >= 1 && len <= 4);
      if (p[0] && p[0] <= data[24] &&
          std::all_of(p, p + len, [&](uint8_t n) { return n == p[0]; }))
        significant = p[0];
    } else if (type == "cICP") {
      require(!seenIDAT && !tagged && len == 4 && p[2] == 0 && p[3] == 1,
              "Unsupported PNG color encoding");
      seq.color.primaries = p[0];
      seq.color.transfer = p[1];
      tagged = true;
    } else if (type == "mDCv") {
      check(!seenIDAT && len == 24 && seq.masteringDisplay.empty());
      seq.masteringDisplay.assign(p, p + len);
    } else if (type == "cLLi") {
      check(!seenIDAT && len == 8);
      seq.color.maxCLL = word(p);
      seq.color.maxFALL = word(p + 4);
    } else if (type == "gAMA") {
      check(!seenIDAT && len == 4);
      if (word(p) == 100000)
        fallback.transfer = 8;
      else
        legacy |= word(p) != 45455;
    } else if (type == "cHRM") {
      check(!seenIDAT && len == 32);
      auto matches = [&](const std::array<uint32_t, 8> &points) {
        for (int i = 0; i < 8; ++i)
          if (word(p + 4 * i) != points[i])
            return false;
        return true;
      };
      if (matches({31270, 32900, 68000, 32000, 26500, 69000, 15000, 6000}))
        fallback.primaries = 12;
      else if (matches({31270, 32900, 70800, 29200, 17000, 79700, 13100, 4600}))
        fallback.primaries = 9;
      else
        legacy |=
            !matches({31270, 32900, 64000, 33000, 30000, 60000, 15000, 6000});
    } else if (type == "PLTE" || type == "tRNS") {
      check(!seenIDAT);
      chunk(common, type.c_str(), p, len);
    } else
      require((c[4] & 32) && type != "eXIf", "Unsupported PNG metadata");
  }
  if (!tagged && seq.icc.empty()) {
    seq.color.transfer = fallback.transfer;
    seq.color.primaries = fallback.primaries;
  }
  require(!legacy || tagged || !seq.icc.empty(),
          "Unspecified custom PNG color space");
  if (!significant && data[25] == 0 && data[24] < 8)
    significant = data[24];
  if (significant && significant < seq.precision.bits) {
    Precision target{significant, 0};
    if (std::all_of(
            seq.frames.begin(), seq.frames.end(),
            [&](const Image &f) { return exactSignificance(f, target); }) &&
        (seq.poster.data.empty() || exactSignificance(seq.poster, target))) {
      for (auto &f : seq.frames)
        rescale(f, target);
      if (!seq.poster.data.empty())
        rescale(seq.poster, target);
      seq.precision = target;
    }
  }
  check(ended && seq.frames.size() == std::max(1u, count),
        "Missing PNG frames");
}
