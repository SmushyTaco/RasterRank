#pragma once
#include <numeric>
#include <lcms2.h>
#include <zlib.h>
#include <gif_lib.h>
#include <webp/demux.h>
#include <webp/mux.h>
using Bytes = std::vector<uint8_t>;
using std::string;
struct Unsupported : std::runtime_error {
  using runtime_error::runtime_error;
};
void check(bool ok, const char *msg = "Invalid data or codec failure") {
  if (!ok)
    throw std::runtime_error(msg);
}
void require(bool ok, const char *msg = "Unsupported image features") {
  if (!ok)
    throw Unsupported(msg);
}
uint32_t word(const uint8_t *p) {
  return uint32_t(p[0]) << 24 | uint32_t(p[1]) << 16 | uint32_t(p[2]) << 8 |
         p[3];
}
size_t maxPixels = 0;
void dimensions(uint32_t w, uint32_t h) {
  check(w && h && w <= 1000000 && h <= 1000000 && uint64_t(w) * h <= maxPixels,
        "Image dimensions exceed pixel limit");
}
struct Image {
  uint32_t w = 0, h = 0;
  Bytes data;
  void init(uint32_t width, uint32_t height) {
    dimensions(width, height);
    w = width;
    h = height;
    data.resize(size_t(w) * h * 4);
  }
  bool alpha() const {
    for (size_t i = 3; i < data.size(); i += 4)
      if (data[i] != 255)
        return true;
    return false;
  }
};
void writeBytes(const uint8_t *p, size_t n) {
  std::cout.write(reinterpret_cast<const char *>(p), n);
  check(bool(std::cout), "Output error");
}

constexpr uint32_t profileLimit = 4194304;
constexpr uint32_t frameLimit = 65535;
void append32(Bytes &bytes, uint32_t value) {
  for (int shift : {24, 16, 8, 0})
    bytes.push_back(uint8_t(value >> shift));
}
uint32_t narrow(uint64_t n) {
  require(n <= UINT32_MAX, "Timing outside representable range");
  return uint32_t(n);
}
struct Delay {
  uint32_t n, d;
  Delay(uint64_t numerator, uint64_t denominator) {
    check(denominator != 0, "Invalid timebase");
    auto gcd = std::gcd(numerator, denominator);
    n = narrow(numerator / gcd);
    d = narrow(denominator / gcd);
  }
  uint32_t ticks(uint32_t frequency) const {
    require(n && frequency % d == 0, "Cannot preserve frame delay exactly");
    return narrow(uint64_t(n) * (frequency / d));
  }
};
// The canonical sequence stores each full canvas after blending and before
// disposal. An empty timeline denotes a still. Zero plays means repeat
// indefinitely.
struct Sequence {
  std::vector<Image> frames;
  std::vector<Delay> delays;
  uint32_t plays = 1;
  Bytes icc;
  Image poster; // Distinct APNG default image outside the playback timeline.
  bool animated() const { return !delays.empty(); }
  const Image &first() const { return frames.front(); }
  void bound(uint32_t w, uint32_t h, size_t count) const {
    dimensions(w, h);
    check(count > 0 && count <= frameLimit &&
              uint64_t(w) * h * count <= maxPixels,
          "Animation exceeds frame or pixel limit");
  }
  Image &add(uint32_t w, uint32_t h) {
    bound(w, h, frames.size() + 1);
    if (!frames.empty())
      require(w == first().w && h == first().h, "Variable canvas dimensions");
    auto &result = frames.emplace_back();
    result.init(w, h);
    return result;
  }
  void validate() const {
    check(!frames.empty() &&
          (animated() ? delays.size() == frames.size() : frames.size() == 1));
    if (!icc.empty()) {
      require(icc.size() <= profileLimit, "Oversized ICC profile");
      auto profile = cmsOpenProfileFromMem(icc.data(), uint32_t(icc.size()));
      require(profile && cmsGetColorSpace(profile) == cmsSigRgbData,
              "Invalid or non-RGB ICC profile");
      cmsCloseProfile(profile);
    }
  }
  uint32_t frequency() const {
    uint32_t hz = 1;
    for (auto delay : delays)
      hz = narrow(uint64_t(hz / std::gcd(hz, delay.d)) * delay.d);
    return hz;
  }
  bool alpha() const {
    return std::any_of(frames.begin(), frames.end(),
                       [](const Image &f) { return f.alpha(); });
  }
};
// Width, height, timeline length, play count, ICC size and poster flag, then
// rational seconds, profile, RGBA8 frames and an optional poster canvas.
void send(const Sequence &seq) {
  seq.validate();
  Bytes header;
  for (auto field :
       {seq.first().w, seq.first().h, uint32_t(seq.delays.size()), seq.plays,
        uint32_t(seq.icc.size()), uint32_t(!seq.poster.data.empty())})
    append32(header, field);
  for (auto delay : seq.delays) {
    append32(header, delay.n);
    append32(header, delay.d);
  }
  writeBytes(header.data(), header.size());
  if (!seq.icc.empty())
    writeBytes(seq.icc.data(), seq.icc.size());
  for (auto &im : seq.frames)
    writeBytes(im.data.data(), im.data.size());
  if (!seq.poster.data.empty())
    writeBytes(seq.poster.data.data(), seq.poster.data.size());
}
Sequence receive(const Bytes &data) {
  check(data.size() >= 24);
  auto p = data.data();
  uint32_t w = word(p), h = word(p + 4), n = word(p + 8),
           iccSize = word(p + 16);
  Sequence seq;
  const auto poster = word(p + 20);
  check(poster <= 1 && (!poster || n));
  seq.bound(w, h, size_t(std::max(1u, n)) + poster);
  seq.plays = word(p + 12);
  size_t stride = size_t(w) * h * 4;
  check(iccSize <= profileLimit &&
        data.size() ==
            24 + 8 * n + iccSize + stride * (std::max(1u, n) + poster));
  p += 24;
  for (uint32_t i = 0; i < n; ++i, p += 8)
    seq.delays.emplace_back(word(p), word(p + 4));
  seq.icc.assign(p, p + iccSize);
  p += iccSize;
  for (uint32_t i = 0; i < std::max(1u, n); ++i, p += stride) {
    auto &im = seq.add(w, h);
    std::memcpy(im.data.data(), p, stride);
  }
  if (poster) {
    seq.poster.init(w, h);
    std::memcpy(seq.poster.data.data(), p, stride);
  }
  seq.validate();
  return seq;
}
