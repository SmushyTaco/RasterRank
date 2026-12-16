// One request per subprocess. Encoders get big-endian width, height and RGBA8.
// No user paths, shell commands, or network operations enter this helper.
#include <algorithm>
#include <array>
#include <avif/avif.h>
#include <cstdint>
#include <cstring>
#include <iostream>
#include <jxl/decode.h>
#include <jxl/encode.h>
#include <memory>
#include <png.h>
#include <stdexcept>
#include <string>
#include <turbojpeg.h>
#include <vector>
#include <webp/decode.h>
#include <webp/encode.h>
#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#endif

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
void pngWrite(png_structp png, png_bytep block, png_size_t size) {
  auto &dest = *static_cast<Bytes *>(png_get_io_ptr(png));
  dest.insert(dest.end(), block, block + size);
}
Bytes encodePng(const Image &im, int setting) {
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
  bool alpha = im.alpha();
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
void decodePng(Image &im, const Bytes &b) {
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
void decodeJpeg(Image &im, const Bytes &b) {
  auto h = tj3Init(TJINIT_DECOMPRESS);
  check(h);
  check(tj3DecompressHeader(h, b.data(), b.size()) == 0);
  require(tj3Get(h, TJPARAM_PRECISION) == 8 &&
          tj3Get(h, TJPARAM_COLORSPACE) != TJCS_CMYK &&
          tj3Get(h, TJPARAM_COLORSPACE) != TJCS_YCCK);
  im.init(tj3Get(h, TJPARAM_JPEGWIDTH), tj3Get(h, TJPARAM_JPEGHEIGHT));
  check(tj3Decompress8(h, b.data(), b.size(), im.data.data(), 0, TJPF_RGBA) ==
        0);
  tj3Destroy(h);
}
void decodeWebp(Image &im, const Bytes &b) {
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
void decodeAvif(Image &im, const Bytes &b) {
  auto dec = avifDecoderCreate();
  check(dec);
  dec->imageSizeLimit = uint32_t(maxPixels);
  dec->maxThreads = 1;
  check(avifDecoderSetIOMemory(dec, b.data(), b.size()) == AVIF_RESULT_OK &&
            avifDecoderParse(dec) == AVIF_RESULT_OK,
        "Invalid AVIF or pixel limit exceeded");
  auto p = dec->image;
  require(dec->imageCount == 1 && p->depth == 8 && !p->transformFlags &&
              !p->icc.size && !p->exif.size && !p->gainMap &&
              !p->alphaPremultiplied,
          "AVIF animation, depth, transforms or color metadata");
  require(
      (p->colorPrimaries == AVIF_COLOR_PRIMARIES_BT709 ||
       p->colorPrimaries == AVIF_COLOR_PRIMARIES_UNSPECIFIED) &&
          (p->transferCharacteristics == AVIF_TRANSFER_CHARACTERISTICS_SRGB ||
           p->transferCharacteristics ==
               AVIF_TRANSFER_CHARACTERISTICS_UNSPECIFIED),
      "Non-sRGB AVIF");
  im.init(p->width, p->height);
  check(avifDecoderNextImage(dec) == AVIF_RESULT_OK);
  avifRGBImage rgb;
  avifRGBImageSetDefaults(&rgb, p);
  rgb.format = AVIF_RGB_FORMAT_RGBA;
  rgb.rowBytes = im.w * 4;
  rgb.pixels = im.data.data();
  check(avifImageYUVToRGB(p, &rgb) == AVIF_RESULT_OK);
  avifDecoderDestroy(dec);
}
Bytes encodeAvif(const Image &im, int speed) {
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
  rgb.ignoreAlpha = !im.alpha();
  check(avifImageRGBToYUV(p, &rgb) == AVIF_RESULT_OK);
  auto enc = avifEncoderCreate();
  check(enc);
  enc->codecChoice = AVIF_CODEC_CHOICE_AOM;
  enc->maxThreads = 1;
  enc->speed = speed;
  enc->quality = enc->qualityAlpha = AVIF_QUALITY_LOSSLESS;
  avifRWData data = AVIF_DATA_EMPTY;
  auto result = avifEncoderWrite(enc, p, &data);
  check(result == AVIF_RESULT_OK, avifResultToString(result));
  Bytes out(data.data, data.data + data.size);
  avifRWDataFree(&data);
  avifEncoderDestroy(enc);
  avifImageDestroy(p);
  return out;
}
const JxlPixelFormat layout{4, JXL_TYPE_UINT8, JXL_NATIVE_ENDIAN, 0};
void decodeJxl(Image &im, const Bytes &b) {
  auto d = JxlDecoderCreate(nullptr);
  check(d);
  check(
      JxlDecoderSubscribeEvents(d, JXL_DEC_BASIC_INFO | JXL_DEC_COLOR_ENCODING |
                                       JXL_DEC_FULL_IMAGE) == JXL_DEC_SUCCESS);
  JxlDecoderSetKeepOrientation(d, JXL_TRUE);
  JxlDecoderSetInput(d, b.data(), b.size());
  JxlDecoderCloseInput(d);
  bool completed = false;
  for (;;) {
    auto s = JxlDecoderProcessInput(d);
    if (s == JXL_DEC_SUCCESS)
      break;
    if (s == JXL_DEC_BASIC_INFO) {
      JxlBasicInfo info{};
      check(JxlDecoderGetBasicInfo(d, &info) == JXL_DEC_SUCCESS);
      require(info.bits_per_sample == 8 && !info.exponent_bits_per_sample &&
                  !info.have_animation &&
                  info.orientation == JXL_ORIENT_IDENTITY &&
                  info.alpha_bits <= 8 && !info.alpha_premultiplied &&
                  info.num_extra_channels == (info.alpha_bits ? 1u : 0u),
              "JPEG XL animation, depth, orientation or extra channels");
      im.init(info.xsize, info.ysize);
    } else if (s == JXL_DEC_COLOR_ENCODING) {
      JxlColorEncoding profile{};
      require(JxlDecoderGetColorAsEncodedProfile(
                  d, JXL_COLOR_PROFILE_TARGET_ORIGINAL, &profile) ==
                      JXL_DEC_SUCCESS &&
                  profile.transfer_function == JXL_TRANSFER_FUNCTION_SRGB &&
                  profile.white_point == JXL_WHITE_POINT_D65 &&
                  (profile.color_space == JXL_COLOR_SPACE_GRAY ||
                   (profile.color_space == JXL_COLOR_SPACE_RGB &&
                    profile.primaries == JXL_PRIMARIES_SRGB)),
              "Non-sRGB JPEG XL");
    } else if (s == JXL_DEC_NEED_IMAGE_OUT_BUFFER) {
      check(JxlDecoderSetImageOutBuffer(d, &layout, im.data.data(),
                                        im.data.size()) == JXL_DEC_SUCCESS);
    } else if (s == JXL_DEC_FULL_IMAGE)
      completed = true;
    else
      throw std::runtime_error("Invalid JPEG XL");
  }
  check(completed);
  JxlDecoderDestroy(d);
}
Bytes encodeJxl(const Image &im, int preset) {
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
  ok(JxlEncoderSetBasicInfo(enc, &info));
  JxlColorEncoding profile;
  JxlColorEncodingSetToSRGB(&profile, JXL_FALSE);
  ok(JxlEncoderSetColorEncoding(enc, &profile));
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
  ok(JxlEncoderAddImageFrame(settings, &layout, im.data.data(),
                             im.data.size()));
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
int main(int argc, char **argv) {
  try {
#ifdef _WIN32
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
#endif
    if (argc == 2 && string(argv[1]) == "version") {
      char versions[256];
      avifCodecVersions(versions);
      std::cout << "webp=" << WebPGetEncoderVersion()
                << "\navif=" << avifVersion() << " " << versions
                << "\njxl=" << JxlEncoderVersion()
                << "\npng=" << PNG_LIBPNG_VER_STRING << "\njpeg=" << "turbojpeg-3"
                << "\n";
      return 0;
    }
    check(argc == 5);
    string action = argv[1], format = argv[2];
    int setting = std::stoi(argv[3]);
    maxPixels = std::stoul(argv[4]);
    check(maxPixels && maxPixels <= 268435456);
    Bytes in;
    std::array<char, 65536> buf;
    while (std::cin.read(buf.data(), buf.size()) || std::cin.gcount()) {
      check(in.size() + std::cin.gcount() <= 1073741832u, "Input too large");
      in.insert(in.end(), buf.data(), buf.data() + std::cin.gcount());
    }
    Image im;
    if (action == "decode") {
      if (format == "png")
        decodePng(im, in);
      else if (format == "jpeg")
        decodeJpeg(im, in);
      else if (format == "webp")
        decodeWebp(im, in);
      else if (format == "jxl")
        decodeJxl(im, in);
      else if (format == "avif")
        decodeAvif(im, in);
      else
        throw Unsupported("Unsupported format");
      for (auto v : {im.w, im.h})
        for (int shift : {24, 16, 8, 0})
          std::cout.put(char((v >> shift) & 255));
      writeBytes(im.data.data(), im.data.size());
    } else {
      check(action == "encode" && in.size() >= 8);
      im.w = word(in.data());
      im.h = word(in.data() + 4);
      dimensions(im.w, im.h);
      check(in.size() == size_t(im.w) * im.h * 4 + 8);
      in.erase(in.begin(), in.begin() + 8);
      im.data.swap(in);
      Bytes out;
      if (format == "png")
        out = encodePng(im, setting);
      else if (format == "webp")
        out = encodeWebp(im, setting);
      else if (format == "jxl")
        out = encodeJxl(im, setting);
      else if (format == "avif")
        out = encodeAvif(im, setting);
      else
        throw Unsupported("Unsupported format");
      writeBytes(out.data(), out.size());
    }
    return 0;
  } catch (const Unsupported &e) {
    std::cerr << e.what();
    return 3;
  } catch (const std::exception &e) {
    std::cerr << e.what();
    return 1;
  }
}

