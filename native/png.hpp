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
  png_set_IHDR(png, info, im.w, im.h, 8,
               alpha ? PNG_COLOR_TYPE_RGBA : PNG_COLOR_TYPE_RGB,
               PNG_INTERLACE_NONE, 0, 0);
  png_set_compression_level(png, setting == 0 ? 2 : setting == 1 ? 6 : 9);
  if (setting >= 3)
    png_set_filter(png, 0,
                   setting == 3   ? PNG_FILTER_NONE
                   : setting == 4 ? PNG_FILTER_SUB
                                  : PNG_FILTER_UP);
  png_write_info(png, info);
  if (!alpha)
    png_set_filler(png, 0, PNG_FILLER_AFTER);
  for (uint32_t y = 0; y < im.h; y++)
    png_write_row(png, im.data.data() + size_t(y) * im.w * 4);
  png_write_end(png, nullptr);
  png_destroy_write_struct(&png, &info);
  return out;
}
void readPngFrame(Image &im, const Bytes &b) {
  check(b.size() >= 33);
  require(b[24] <= 8, "High-depth PNG");
  for (size_t offset = 8; offset + 12 <= b.size();) {
    auto c = b.data() + offset;
    auto n = word(c);
    check(n <= b.size() - offset - 12);
    string type(reinterpret_cast<const char *>(c + 4), 4);
    require(type != "acTL" && type != "iCCP" && type != "eXIf" &&
                type != "cICP" && type != "mDCv" && type != "cLLi",
            "Animation or protected PNG metadata");
    if (type == "gAMA")
      require(n == 4 && word(c + 8) == 45455, "Non-sRGB gamma");
    if (type == "cHRM") {
      const uint32_t rgb[] = {31270, 32900, 64000, 33000,
                              30000, 60000, 15000, 6000};
      check(n == 32);
      for (int i = 0; i < 8; i++)
        require(word(c + 8 + 4 * i) == rgb[i], "Custom chromaticities");
    }
    offset += 12 + n;
  }
  png_image p{};
  p.version = PNG_IMAGE_VERSION;
  check(png_image_begin_read_from_memory(&p, b.data(), b.size()) != 0);
  im.init(p.width, p.height);
  p.format = PNG_FORMAT_RGBA;
  check(png_image_finish_read(&p, nullptr, im.data.data(), 0, nullptr) != 0);
  png_image_free(&p);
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
  if (!seq.animated() && seq.icc.empty())
    return encodePng(seq.first(), setting);
  Bytes out;
  uint32_t index = 0;
  const size_t extra = seq.poster.data.empty() ? 0 : 1;
  for (size_t i = 0; i < seq.frames.size() + extra; ++i) {
    auto &im = i < extra ? seq.poster : seq.frames[i - extra];
    auto png = encodePng(im, setting, seq.animated());
    if (!i) {
      out.insert(out.end(), png.begin(), png.begin() + 33);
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
void over(uint8_t *dst, const uint8_t *src) {
  if (!src[3])
    return;
  if (src[3] == 255 || !dst[3]) {
    std::memcpy(dst, src, 4);
    return;
  }
  unsigned w = 255 * src[3], v = (255 - src[3]) * dst[3], a = w + v;
  for (int c = 0; c < 3; ++c)
    dst[c] = uint8_t((src[c] * w + dst[c] * v + a / 2) / a);
  dst[3] = uint8_t((a + 127) / 255);
}
void decodePng(Sequence &seq, const Bytes &data) {
  check(data.size() >= 33 && word(data.data() + 8) == 13 &&
        !std::memcmp(data.data() + 12, "IHDR", 4));
  const auto w = word(data.data() + 16), h = word(data.data() + 20);
  dimensions(w, h);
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
      canvas.init(w, h);
    }
    if (dispose == 2 && !poster)
      previous = canvas.data;
    for (uint32_t row = 0; row < height; ++row) {
      auto dst = canvas.data.data() + 4 * (size_t(y + row) * w + x);
      auto src = patch.data.data() + 4 * size_t(row) * width;
      if (!blend)
        std::memcpy(dst, src, width * 4);
      else
        for (uint32_t col = 0; col < width; ++col)
          over(dst + col * 4, src + col * 4);
    }
    if (poster) {
      if (previous != canvas.data)
        seq.poster = Image{w, h, std::move(previous)};
      if (dispose == 2)
        previous.assign(canvas.data.size(), 0);
      poster = false;
    }
    seq.frames.push_back(canvas);
    if (dispose == 2)
      canvas.data.swap(previous);
    if (dispose == 1)
      for (uint32_t row = 0; row < height; ++row)
        std::memset(canvas.data.data() + 4 * (size_t(y + row) * w + x), 0,
                    width * 4);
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
      canvas.init(w, h);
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
    } else if (type == "PLTE" || type == "tRNS" || type == "gAMA" ||
               type == "cHRM" || type == "sRGB") {
      check(!seenIDAT);
      chunk(common, type.c_str(), p, len);
    } else
      require((c[4] & 32) && type != "eXIf" && type != "cICP" &&
                  type != "mDCv" && type != "cLLi",
              "Unsupported PNG metadata");
  }
  check(ended && seq.frames.size() == std::max(1u, count),
        "Missing PNG frames");
}
