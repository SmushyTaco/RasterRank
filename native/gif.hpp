#pragma once
// Decode rows incrementally so malicious frame counts cannot bypass the pixel
// budget.
struct GifInput {
  const uint8_t *p;
  size_t length;
};
int readGif(GifFileType *file, GifByteType *dest, int count) {
  auto &in = *static_cast<GifInput *>(file->UserData);
  size_t n = std::min(in.length, size_t(count));
  std::memcpy(dest, in.p, n);
  in.p += n;
  in.length -= n;
  return int(n);
}
void decodeGif(Sequence &seq, const Bytes &bytes) {
  GifInput input{bytes.data(), bytes.size()};
  int err = 0;
  auto gif = DGifOpen(&input, readGif, &err);
  check(gif, "Invalid GIF");
  Image canvas;
  canvas.init(gif->SWidth, gif->SHeight);
  int transparent = -1, disposal = 0, delay = 0;
  for (;;) {
    GifRecordType type;
    check(DGifGetRecordType(gif, &type) == GIF_OK, "Truncated GIF");
    if (type == TERMINATE_RECORD_TYPE)
      break;
    if (type == EXTENSION_RECORD_TYPE) {
      int code = 0;
      GifByteType *block = nullptr;
      check(DGifGetExtension(gif, &code, &block) == GIF_OK);
      if (code == GRAPHICS_EXT_FUNC_CODE) {
        check(block && block[0] == 4);
        disposal = (block[1] >> 2) & 7;
        require(disposal <= 3 && !(block[1] & 2),
                "Unsupported GIF disposal or user input");
        transparent = (block[1] & 1) ? block[4] : -1;
        delay = block[2] + 256 * block[3];
      }
      require(code != PLAINTEXT_EXT_FUNC_CODE, "GIF plain text rendering");
      bool loop = false;
      if (code == APPLICATION_EXT_FUNC_CODE && block && block[0] == 11) {
        string name(reinterpret_cast<char *>(block + 1), 11);
        loop = name == "NETSCAPE2.0" || name == "ANIMEXTS1.0";
        require(name != "ICCRGBG1012", "GIF with ICC profile");
      }
      while (block) {
        check(DGifGetExtensionNext(gif, &block) == GIF_OK);
        if (loop) {
          check(block && block[0] == 3 && block[1] == 1,
                "Invalid GIF loop extension");
          uint32_t repeats = block[2] + 256 * block[3];
          seq.plays = repeats ? repeats + 1 : 0;
          loop = false;
        }
      }
      continue;
    }
    check(type == IMAGE_DESC_RECORD_TYPE && DGifGetImageDesc(gif) == GIF_OK);
    auto &r = gif->Image;
    check(r.Width > 0 && r.Height > 0 && r.Left >= 0 && r.Top >= 0 &&
              uint32_t(r.Left + r.Width) <= canvas.w &&
              uint32_t(r.Top + r.Height) <= canvas.h,
          "Invalid GIF frame");
    seq.bound(canvas.w, canvas.h, seq.frames.size() + 1);
    auto map = r.ColorMap ? r.ColorMap : gif->SColorMap;
    check(map);
    auto clear = [&](int x, int y, int w, int h) {
      std::array<uint8_t, 4> color{};
      if (transparent < 0 && gif->SColorMap && gif->SBackGroundColor >= 0 &&
          gif->SBackGroundColor < gif->SColorMap->ColorCount) {
        auto c = gif->SColorMap->Colors[gif->SBackGroundColor];
        color = {c.Red, c.Green, c.Blue, 255};
      }
      for (int j = y; j < y + h; ++j)
        for (int i = x; i < x + w; ++i)
          std::memcpy(canvas.data.data() + 4 * (size_t(j) * canvas.w + i),
                      color.data(), 4);
    };
    if (seq.frames.empty())
      clear(0, 0, canvas.w, canvas.h);
    Bytes previous;
    if (disposal == 3)
      previous = canvas.data;
    Bytes row(r.Width);
    auto rows = [&](int start, int step) {
      for (int y = start; y < r.Height; y += step) {
        check(DGifGetLine(gif, row.data(), r.Width) == GIF_OK,
              "Invalid GIF row");
        for (int x = 0; x < r.Width; ++x) {
          int index = row[x];
          if (index == transparent)
            continue;
          check(index < map->ColorCount, "Invalid GIF palette index");
          auto c = map->Colors[index];
          auto p = canvas.data.data() +
                   4 * (size_t(r.Top + y) * canvas.w + r.Left + x);
          p[0] = c.Red;
          p[1] = c.Green;
          p[2] = c.Blue;
          p[3] = 255;
        }
      }
    };
    if (r.Interlace) {
      rows(0, 8);
      rows(4, 8);
      rows(2, 4);
      rows(1, 2);
    } else
      rows(0, 1);
    seq.frames.push_back(canvas);
    seq.delays.emplace_back(delay, 100);
    if (disposal == 2)
      clear(r.Left, r.Top, r.Width, r.Height);
    if (disposal == 3)
      canvas.data.swap(previous);
    transparent = -1;
    delay = disposal = 0;
  }
  check(DGifCloseFile(gif, &err) == GIF_OK);
  if (seq.frames.size() == 1) {
    seq.delays.clear();
    seq.plays = 1;
  }
}
