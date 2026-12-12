# Third-party notices

This prototype bundles unmodified runtime binaries and model artifacts from the
projects below. The packaging script copies the complete upstream license texts
into the release directory; this file is only an index and is not a substitute
for those licenses.

- FunASR C++ runtime — MIT (`FunASR-LICENSE.txt`)
- FunASR model artifacts — see `FunASR-MODEL_LICENSE.txt`
- 3D-Speaker / CAM++ — Apache License 2.0 (`3D-Speaker-LICENSE.txt`)
- ONNX Runtime 1.16.1 — MIT and bundled third-party notices
- FFmpeg — LGPL/GPL configuration-specific terms; this build is produced by
  the pinned vcpkg FFmpeg port and its copyright file is included
- WebRTC Audio Processing / AEC3 — BSD 3-Clause; the Windows build uses the
  pinned vcpkg WebRTC port and includes its copyright file
- Abseil, AOM, JsonCpp, libsrtp, libvpx, libyuv, OpenSSL, Opus and PFFFT —
  statically linked WebRTC dependencies; each vcpkg copyright file is included
- glog 0.7.0 and yaml-cpp 0.6.0 — the licenses matching the FunASR vendored
  source versions are included
- Microsoft Visual C++ Runtime — Microsoft redistributable-code terms

Model redistribution and FFmpeg codec licensing must be reviewed before this
package is shared outside the machine on which it was built.
