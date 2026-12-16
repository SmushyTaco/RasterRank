#pragma once
#include <numeric>
#include <cmath>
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
size_t maxPixels = 0, maxRawBytes = 0;
constexpr size_t headerSize = 92;

// Sample precision is shared by all RGBA components, including the alpha plane.
// Wire buffers use little-endian samples on every supported x64/ARM64 host.
struct Precision {
  uint32_t bits = 8, exponent = 0;
  unsigned bytes() const { return bits <= 8 ? 1 : bits <= 16 ? 2 : 4; }
  uint32_t peak() const {
    return exponent ? (bits == 16 ? 0x3c00u : 0x3f800000u)
                    : (bits == 32 ? UINT32_MAX : ((1u << bits) - 1));
  }
  void validate() const {
    require((!exponent && bits >= 1 && bits <= 32) ||
                (bits == 16 && exponent == 5) || (bits == 32 && exponent == 8),
            "Unsupported sample type");
  }
};
uint32_t sample(const uint8_t *p, unsigned size) {
  uint32_t v = 0;
  std::memcpy(&v, p, size);
  return v;
}
void put(uint8_t *p, unsigned size, uint32_t v) { std::memcpy(p, &v, size); }
uint32_t scaled(uint32_t v, uint32_t from, uint32_t to) {
  return uint32_t((uint64_t(v) * to + from / 2) / from);
}
uint32_t floatBits(float value) {
  uint32_t v;
  std::memcpy(&v, &value, 4);
  return v;
}
float bitsFloat(uint32_t value) {
  float v;
  std::memcpy(&v, &value, 4);
  return v;
}
// CICP numbers describe nonlinear RGB samples. Light levels use PNG units of
// 1/10000 cd/m². Optional JXL tone mapping fields are exact IEEE binary32.
struct Color {
  uint32_t primaries = 1, transfer = 13, maxCLL = 0, maxFALL = 0;
  uint32_t intensity = 0, minimum = 0, relative = 0, linear = 0;
  bool srgb() const { return primaries == 1 && transfer == 13; }
  bool lights() const { return maxCLL || maxFALL; }
  bool tone() const { return intensity || minimum || relative || linear; }
  void validate() const {
    require(primaries == 1 || primaries == 9 || primaries == 12,
            "Unsupported color primaries");
    require(transfer == 1 || transfer == 8 || transfer == 13 ||
                transfer == 16 || transfer == 18,
            "Unsupported transfer curve");
    require(relative <= 1 && std::isfinite(bitsFloat(intensity)) &&
                std::isfinite(bitsFloat(minimum)) &&
                std::isfinite(bitsFloat(linear)),
            "Invalid tone mapping");
  }
};
void dimensions(uint32_t w, uint32_t h) {
  check(w && h && w <= 1000000 && h <= 1000000 && uint64_t(w) * h <= maxPixels,
        "Image dimensions exceed pixel limit");
}
struct Image {
  uint32_t w = 0, h = 0;
  Bytes data;
  Precision precision;
  unsigned stride() const { return 4 * precision.bytes(); }
  void init(uint32_t width, uint32_t height, Precision format = {}) {
    format.validate();
    precision = format;
    check(uint64_t(width) * height <= maxRawBytes / stride(),
          "Decoded byte limit exceeded");
    dimensions(width, height);
    w = width;
    h = height;
    data.resize(size_t(w) * h * stride());
  }
  bool alpha() const {
    for (size_t i = 3 * precision.bytes(); i < data.size(); i += stride())
      if (sample(data.data() + i, precision.bytes()) != precision.peak())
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
  Precision precision;
  Color color;
  Bytes masteringDisplay;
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
              uint64_t(w) * h * count <=
                  std::min(maxPixels, maxRawBytes / (4 * precision.bytes())),
          "Animation exceeds frame or pixel limit");
  }
  Image &add(uint32_t w, uint32_t h) {
    bound(w, h, frames.size() + 1);
    if (!frames.empty())
      require(w == first().w && h == first().h, "Variable canvas dimensions");
    auto &result = frames.emplace_back();
    result.init(w, h, precision);
    return result;
  }
  void validate() const {
    precision.validate();
    color.validate();
    check(!frames.empty() &&
          (animated() ? delays.size() == frames.size() : frames.size() == 1));
    const auto validateCanvas = [&](const Image &f) {
      check(f.precision.bits == precision.bits &&
                f.precision.exponent == precision.exponent &&
                f.data.size() == size_t(f.w) * f.h * f.stride(),
            "Frame precision mismatch");
      const auto size = precision.bytes();
      if (!precision.exponent && precision.bits == size * 8)
        return;
      for (size_t i = 0; i < f.data.size(); i += size) {
        auto v = sample(f.data.data() + i, size);
        if (!precision.exponent)
          check(v <= precision.peak(), "Sample outside declared bit depth");
        else
          require(size == 2 ? (v & 0x7c00) != 0x7c00
                            : std::isfinite(bitsFloat(v)),
                  "Non-finite floating point image");
      }
    };
    for (const auto &f : frames)
      validateCanvas(f);
    if (!poster.data.empty())
      validateCanvas(poster);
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
// Width, height, timeline length, play count, ICC size, poster flag, precision
// and color, then rational seconds, profile, RGBA frames and an optional poster
// canvas.
void send(const Sequence &seq) {
  seq.validate();
  Bytes header;
  for (auto field :
       {seq.first().w, seq.first().h, uint32_t(seq.delays.size()), seq.plays,
        uint32_t(seq.icc.size()), uint32_t(!seq.poster.data.empty()),
        seq.precision.bits, seq.precision.exponent, seq.color.primaries,
        seq.color.transfer, seq.color.maxCLL, seq.color.maxFALL,
        seq.color.intensity, seq.color.minimum, seq.color.relative,
        seq.color.linear})
    append32(header, field);
  check(seq.masteringDisplay.empty() || seq.masteringDisplay.size() == 24);
  append32(header, uint32_t(seq.masteringDisplay.size()));
  header.insert(header.end(), seq.masteringDisplay.begin(),
                seq.masteringDisplay.end());
  header.resize(headerSize);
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
  check(data.size() >= headerSize);
  auto p = data.data();
  uint32_t w = word(p), h = word(p + 4), n = word(p + 8),
           iccSize = word(p + 16);
  Sequence seq;
  seq.precision = {word(p + 24), word(p + 28)};
  seq.precision.validate();
  seq.color = {word(p + 32), word(p + 36), word(p + 40), word(p + 44),
               word(p + 48), word(p + 52), word(p + 56), word(p + 60)};
  check(word(p + 64) == 0 || word(p + 64) == 24);
  seq.masteringDisplay.assign(p + 68, p + 68 + word(p + 64));
  const auto poster = word(p + 20);
  check(poster <= 1 && (!poster || n));
  seq.bound(w, h, size_t(std::max(1u, n)) + poster);
  seq.plays = word(p + 12);
  size_t stride = size_t(w) * h * 4 * seq.precision.bytes();
  check(iccSize <= profileLimit &&
        data.size() ==
            headerSize + 8 * n + iccSize + stride * (std::max(1u, n) + poster));
  p += headerSize;
  for (uint32_t i = 0; i < n; ++i, p += 8)
    seq.delays.emplace_back(word(p), word(p + 4));
  seq.icc.assign(p, p + iccSize);
  p += iccSize;
  for (uint32_t i = 0; i < std::max(1u, n); ++i, p += stride) {
    auto &im = seq.add(w, h);
    std::memcpy(im.data.data(), p, stride);
  }
  if (poster) {
    seq.poster.init(w, h, seq.precision);
    std::memcpy(seq.poster.data.data(), p, stride);
  }
  seq.validate();
  return seq;
}
