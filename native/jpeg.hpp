#pragma once
// Parse only TIFF IFD0. No offset from a marker may escape that marker.
int orientation(const uint8_t *data, size_t length) {
  require(length >= 8, "Short EXIF header");
  const bool le = data[0] == 'I' && data[1] == 'I';
  require(le || (data[0] == 'M' && data[1] == 'M'),
          "Invalid EXIF endian marker");
  auto u16 = [&](size_t off) -> uint32_t {
    require(off <= length - 2, "EXIF offset outside marker");
    return le ? data[off] + 256u * data[off + 1]
              : 256u * data[off] + data[off + 1];
  };
  auto u32 = [&](size_t off) {
    return le ? u16(off) + (u16(off + 2) << 16)
              : (u16(off) << 16) + u16(off + 2);
  };
  require(u16(2) == 42, "Invalid EXIF header");
  size_t start = u32(4);
  if (!start)
    return 1;
  auto count = u16(start);
  require(count <= (length - start - 2) / 12, "Bad EXIF directory");
  for (size_t i = 0; i < count; ++i) {
    size_t pos = start + 2 + i * 12;
    if (u16(pos) != 0x112)
      continue;
    auto value = u16(pos + 8);
    require(u16(pos + 2) == 3 && u32(pos + 4) == 1 && value >= 1 && value <= 8,
            "Invalid EXIF orientation");
    return int(value);
  }
  return 1;
}
void orient(Image &im, int value) {
  if (value == 1)
    return;
  Image next;
  next.init(value >= 5 ? im.h : im.w, value >= 5 ? im.w : im.h, im.precision);
  for (uint32_t y = 0; y < im.h; ++y)
    for (uint32_t x = 0; x < im.w; ++x) {
      auto a = (value == 2 || value == 3 || value == 7 || value == 8)
                   ? im.w - 1 - x
                   : x;
      auto b = (value == 3 || value == 4 || value == 6 || value == 7)
                   ? im.h - 1 - y
                   : y;
      if (value >= 5)
        std::swap(a, b);
      std::memcpy(next.data.data() + im.stride() * (size_t(b) * next.w + a),
                  im.data.data() + im.stride() * (size_t(y) * im.w + x),
                  im.stride());
    }
  im = std::move(next);
}
void decodeJpeg(Sequence &seq, const Bytes &b) {
  int rotate = 1;
  std::vector<Bytes> parts;
  bool exif = false;
  for (size_t pos = 2; pos < b.size();) {
    check(b[pos] == 255, "Invalid JPEG marker");
    while (pos < b.size() && b[pos] == 255)
      ++pos;
    check(pos < b.size());
    auto code = b[pos++];
    if (code == 0xda || code == 0xd9)
      break;
    if (code == 1 || (code >= 0xd0 && code <= 0xd7))
      continue;
    check(pos + 2 <= b.size());
    size_t size = 256u * b[pos] + b[pos + 1];
    check(size >= 2 && size <= b.size() - pos);
    auto p = b.data() + pos + 2;
    pos += size;
    size -= 2;
    if (code == 0xe1 && size >= 6 && !std::memcmp(p, "Exif\0\0", 6)) {
      require(!exif, "Multiple EXIF directories");
      exif = true;
      rotate = orientation(p + 6, size - 6);
    }
    if (code == 0xe2 && size >= 4)
      require(std::memcmp(p, "MPF\0", 4) != 0, "Multi-picture JPEG");
    if (code == 0xe2 && size >= 12 && !std::memcmp(p, "ICC_PROFILE\0", 12)) {
      require(size > 14 && p[12] > 0 && p[12] <= p[13], "Bad ICC sequence");
      if (parts.empty())
        parts.resize(p[13]);
      require(parts.size() == p[13] && parts[p[12] - 1].empty(),
              "Duplicate ICC fragment");
      parts[p[12] - 1].assign(p + 14, p + size);
    }
  }
  for (auto &part : parts) {
    require(!part.empty() && seq.icc.size() + part.size() <= profileLimit,
            "Missing or oversized ICC data");
    seq.icc.insert(seq.icc.end(), part.begin(), part.end());
  }
  auto &im = seq.frames.emplace_back();
  auto h = tj3Init(TJINIT_DECOMPRESS);
  check(h);
  check(tj3DecompressHeader(h, b.data(), b.size()) == 0);
  int bits = tj3Get(h, TJPARAM_PRECISION);
  require(bits >= 2 && bits <= 16 &&
          tj3Get(h, TJPARAM_COLORSPACE) != TJCS_CMYK &&
          tj3Get(h, TJPARAM_COLORSPACE) != TJCS_YCCK);
  seq.precision.bits = uint32_t(bits);
  im.init(tj3Get(h, TJPARAM_JPEGWIDTH), tj3Get(h, TJPARAM_JPEGHEIGHT),
          seq.precision);
  // Set opaque alpha explicitly. The filler alpha supplied by some TurboJPEG
  // builds is the storage maximum rather than the maximum of a sub-word
  // precision.
  if (bits <= 8)
    check(tj3Decompress8(h, b.data(), b.size(), im.data.data(), 0, TJPF_RGBA) ==
          0);
  else if (bits <= 12)
    check(tj3Decompress12(h, b.data(), b.size(),
                          reinterpret_cast<short *>(im.data.data()), 0,
                          TJPF_RGBA) == 0);
  else
    check(tj3Decompress16(h, b.data(), b.size(),
                          reinterpret_cast<unsigned short *>(im.data.data()), 0,
                          TJPF_RGBA) == 0);
  for (size_t off = 3 * im.precision.bytes(); off < im.data.size();
       off += im.stride())
    put(im.data.data() + off, im.precision.bytes(), im.precision.peak());
  tj3Destroy(h);
  orient(im, rotate);
}
