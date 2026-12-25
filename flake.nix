{
  description = "Paige, a reader that helps you learn a book";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs =
    { self, nixpkgs }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
      ];
      forEach = make: nixpkgs.lib.genAttrs systems (system: make nixpkgs.legacyPackages.${system});
    in
    {
      # `nix run .` starts the app. `nix profile install .` installs it.
      packages = forEach (pkgs: rec {
        default = paige;
        paige = pkgs.callPackage ./packaging/nix/package.nix { };
      });
    };
}
