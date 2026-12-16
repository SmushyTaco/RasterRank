// One request per subprocess. Encoders get the canonical sequence in
// raster.hpp. No user paths, shell commands, or network operations enter this
// helper.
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

#include "raster.hpp"
#include "png.hpp"
#include "gif.hpp"
#include "webp.hpp"
#include "avif.hpp"
#include "jpeg.hpp"
#include "jxl.hpp"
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
                << "\npng=" << PNG_LIBPNG_VER_STRING
                << "\njpeg=" << "turbojpeg-3"
                << "\n";
      return 0;
    }
    check(argc == 6 || argc == 10);
    maxRawBytes = std::stoul(argv[5]);
    check(maxRawBytes && maxRawBytes <= 1073741824u);
    string action = argv[1], format = argv[2];
    int setting = std::stoi(argv[3]);
    JxlGroupOptions group;
    if (argc == 10) {
      check(action == "encode" && format == "jxl" && setting == 11);
      group = {std::stoi(argv[6]), std::stoi(argv[7]), std::stoi(argv[8]),
               std::stoi(argv[9])};
    }
    maxPixels = std::stoul(argv[4]);
    check(maxPixels && maxPixels <= 268435456);
    Bytes in;
    std::array<char, 65536> buf;
    while (std::cin.read(buf.data(), buf.size()) || std::cin.gcount()) {
      check(in.size() + std::cin.gcount() <= 1080000000u, "Input too large");
      in.insert(in.end(), buf.data(), buf.data() + std::cin.gcount());
    }

    Sequence seq;
    if (action == "decode") {
      if (format == "png" || format == "apng")
        decodePng(seq, in);
      else if (format == "gif")
        decodeGif(seq, in);
      else if (format == "jpeg")
        decodeJpeg(seq, in);
      else if (format == "webp")
        decodeWebp(seq, in);
      else if (format == "jxl")
        decodeJxl(seq, in);
      else if (format == "avif")
        decodeAvif(seq, in);
      else
        throw Unsupported("Unsupported format");
      send(seq);
    } else {
      Bytes out;
      if (action == "reconstruct")
        out = reconstruct(in, size_t(setting));
      else if (action == "transcode") {
        decodeJpeg(seq, in);
        seq.validate();
        out = transcode(in, setting);
      } else {
        check(action == "encode");
        seq = receive(in);
        if (format != "png" && format != "apng")
          require(seq.masteringDisplay.empty(),
                  "Unsupported mastering display metadata");
        if (format == "webp")
          require(seq.precision.bits == 8 && seq.color.srgb() &&
                      !seq.color.lights() && !seq.color.tone(),
                  "WebP precision or color incompatible");
        if (format != "jxl")
          require(!seq.color.tone(), "Cannot preserve JPEG XL tone mapping");
        require(seq.poster.data.empty() || format == "apng" || format == "png",
                "Cannot preserve a distinct APNG poster");
        if (format == "png" || format == "apng")
          out = encodePngSequence(seq, setting);
        else if (format == "webp")
          out = encodeWebpSequence(seq, setting);
        else if (format == "jxl")
          out = encodeJxl(seq, setting, group);
        else if (format == "avif")
          out = encodeAvif(seq, setting);
        else
          throw Unsupported("Unsupported format");
      }
      writeBytes(out.data(), out.size());
    }
    return 0;
  } catch (const InvalidJxlStream &e) {
    std::cerr << e.what();
    return 4;
  } catch (const Unsupported &e) {
    std::cerr << e.what();
    return 3;
  } catch (const std::exception &e) {
    std::cerr << e.what();
    return 1;
  }
}
