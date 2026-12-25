{
  lib,
  rustPlatform,
  importNpmLock,
  cargo-tauri,
  cmake,
  glib-networking,
  libayatana-appindicator,
  nodejs,
  pkg-config,
  webkitgtk_4_1,
  wrapGAppsHook3,
  # The address of the account server for a new installation.
  server ? null,
}:

rustPlatform.buildRustPackage {
  pname = "paige";
  version = (lib.importJSON ../../package.json).version;
  src = lib.cleanSource ../..;

  cargoLock.lockFile = ../../Cargo.lock;
  npmDeps = importNpmLock { npmRoot = ../..; };

  nativeBuildInputs = [
    cargo-tauri.hook
    cmake
    importNpmLock.npmConfigHook
    nodejs
    pkg-config
    rustPlatform.bindgenHook
    wrapGAppsHook3
  ];
  # cmake is only for a Rust library.
  dontUseCmakeConfigure = true;
  buildInputs = [
    glib-networking
    libayatana-appindicator
    webkitgtk_4_1
  ];

  buildAndTestSubdir = "src-tauri";
  # The tests run in `npm run check`.
  doCheck = false;
  env = lib.optionalAttrs (server != null) { PAIGE_SERVER = server; };

  # nixpkgs asks for system copies of AWS-LC and SQLite. The app uses the versions of Cargo.lock on every platform.
  preBuild = ''
    unset AWS_LC_SYS_USE_SYSTEM LIBSQLITE3_SYS_USE_PKG_CONFIG
  '';

  # The app loads the tray library at run time.
  preFixup = ''
    gappsWrapperArgs+=(--prefix LD_LIBRARY_PATH : ${lib.makeLibraryPath [ libayatana-appindicator ]})
  '';

  meta = {
    description = "Reader that helps you learn a book";
    homepage = "https://github.com/slax-lab/paige";
    mainProgram = "paige";
    platforms = lib.platforms.linux;
  };
}
