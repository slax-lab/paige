# The system that the packages are made for. Ubuntu 22.04 has the oldest glibc (2.35) with WebKitGTK 4.1.
# This stage makes the packages. It is slow on a Mac, because it is emulated.
FROM --platform=linux/amd64 ubuntu:22.04 AS bundle
RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential ca-certificates curl desktop-file-utils fakeroot file git libayatana-appindicator3-dev librsvg2-dev \
    libssl-dev libwebkit2gtk-4.1-dev patchelf pkg-config rpm xdg-utils && rm -rf /var/lib/apt/lists/*
COPY --from=node:24-bookworm-slim /usr/local /usr/local
# The bundler only asks cargo for the names of the packages.
RUN curl -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain 1.100.1
ENV PATH=/root/.cargo/bin:$PATH APPIMAGE_EXTRACT_AND_RUN=1 CI=true
WORKDIR /work

# The compiler runs at full speed on every computer and uses the libraries of the stage above.
FROM debian:bookworm AS compile
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates clang cmake curl git lld llvm make pkg-config && rm -rf /var/lib/apt/lists/*
COPY --from=node:24-bookworm-slim /usr/local /usr/local
RUN curl -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain 1.100.1 \
    --target x86_64-unknown-linux-gnu
COPY --from=bundle /usr/include /sysroot/usr/include
COPY --from=bundle /usr/share/pkgconfig /sysroot/usr/share/pkgconfig
COPY --from=bundle /usr/lib/gcc /sysroot/usr/lib/gcc
COPY --from=bundle /usr/lib/x86_64-linux-gnu /sysroot/usr/lib/x86_64-linux-gnu
RUN ln -s usr/lib /sysroot/lib && mkdir -p /sysroot/usr/lib64 && ln -s usr/lib64 /sysroot/lib64 && \
    ln -s ../lib/x86_64-linux-gnu/ld-linux-x86-64.so.2 /sysroot/usr/lib64/ld-linux-x86-64.so.2 && \
    find /sysroot -type l -lname '/*' | while read -r link; do ln -sfn "/sysroot$(readlink "$link")" "$link"; done
ENV PATH=/root/.cargo/bin:$PATH CI=true \
    CC_x86_64_unknown_linux_gnu=clang CXX_x86_64_unknown_linux_gnu=clang++ AR_x86_64_unknown_linux_gnu=llvm-ar \
    CFLAGS_x86_64_unknown_linux_gnu="--target=x86_64-linux-gnu --sysroot=/sysroot" \
    CXXFLAGS_x86_64_unknown_linux_gnu="--target=x86_64-linux-gnu --sysroot=/sysroot" \
    CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER=clang \
    CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS="-Clink-arg=--target=x86_64-linux-gnu -Clink-arg=--sysroot=/sysroot -Clink-arg=-fuse-ld=lld" \
    PKG_CONFIG_ALLOW_CROSS=1 PKG_CONFIG_SYSROOT_DIR=/sysroot \
    PKG_CONFIG_LIBDIR=/sysroot/usr/lib/x86_64-linux-gnu/pkgconfig:/sysroot/usr/share/pkgconfig
WORKDIR /work

# A newer system without any development package. The checks install the .deb here.
FROM --platform=linux/amd64 ubuntu:24.04 AS test
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates dbus-x11 fonts-noto-cjk gnome-keyring libsecret-tools libayatana-appindicator3-1 libgl1-mesa-dri webkit2gtk-driver x11-apps xvfb xdotool imagemagick \
    xdg-utils && rm -rf /var/lib/apt/lists/*
COPY --from=node:24-bookworm-slim /usr/local/bin/node /usr/local/bin/node
WORKDIR /work

# A computer with systemd and without a desktop. The check of paige-host restarts it. systemd does not work in an emulator.
FROM ubuntu:24.04 AS host
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates dbus-user-session systemd && \
    rm -rf /var/lib/apt/lists/* && useradd -m -u 1500 -s /bin/bash reader
CMD ["/lib/systemd/systemd"]
