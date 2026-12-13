{
  description = "Selvage's MCP server: the Model Context Protocol front end that drives the session protocol's sync engine";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  inputs.git-hooks = {
    url = "github:cachix/git-hooks.nix";
    inputs.nixpkgs.follows = "nixpkgs";
  };

  outputs = {
    self,
    nixpkgs,
    git-hooks,
  }: let
    systems = [
      "x86_64-linux"
      "aarch64-linux"
    ];

    forAllSystems = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});

    mkSelvage = pkgs: let
      node = pkgs.nodejs_26;

      nodeModules = pkgs.importNpmLock.buildNodeModules {
        npmRoot = self;
        nodejs = node;
      };

      hooks = git-hooks.lib.${pkgs.stdenv.hostPlatform.system}.run {
        src = ./.;

        hooks = {
          alejandra.enable = true;
          deadnix.enable = true;
          check-json.enable = true;
          check-toml.enable = true;
          check-yaml.enable = true;
          check-merge-conflicts.enable = true;
          check-added-large-files.enable = true;
          check-executables-have-shebangs.enable = true;
          check-shebang-scripts-are-executable.enable = true;
          forbid-new-submodules.enable = true;
          actionlint.enable = true;

          lychee = {
            enable = true;
            files = "^(README\\.md|docs/)";
            args = [
              "--config"
              "lychee.toml"
              "--no-progress"
            ];
          };
        };
      };
    in {
      inherit node nodeModules hooks;
    };

    forAllSelvage = f: forAllSystems (pkgs: f pkgs (mkSelvage pkgs));
  in {
    devShells = forAllSelvage (pkgs: selvage: {
      default = pkgs.mkShell {
        packages =
          [
            selvage.node
            pkgs.curl
            pkgs.python3
          ]
          ++ selvage.hooks.enabledPackages;

        inherit (selvage.hooks) shellHook;
      };
    });

    checks = forAllSelvage (
      pkgs: selvage: let
        mkSuite = name: inputs: steps:
          pkgs.runCommand name
          {
            nativeBuildInputs = inputs;
          }
          ''
            cp -r ${self} work
            chmod -R u+w work
            cp -r ${selvage.nodeModules}/node_modules work/node_modules
            chmod -R u+w work/node_modules
            cd work
            export HOME=$TMPDIR
            log=$TMPDIR/suite.log
            if (${pkgs.lib.concatStringsSep " && " steps}) > $log 2>&1; then
              cat $log >&2
              echo "${name}: passed" > $out
            else
              cat $log >&2
              echo "${name}: FAILED" > $out
              exit 1
            fi
          '';
      in {
        typecheck = mkSuite "mcp-typecheck" [selvage.node] ["npm run typecheck"];

        build = mkSuite "mcp-build" [selvage.node] [
          "npm run build"
          "test -f dist/main.js"
          "test -x dist/main.js"
          "head -n 1 dist/main.js | grep -q '^#!/usr/bin/env node$'"
        ];

        suite = mkSuite "mcp-suite" [selvage.node] [
          "npm run build"
          "npm test"
        ];

        pre-commit =
          (selvage.hooks.extendModules {
            modules = [{hooks.lychee.args = pkgs.lib.mkAfter ["--offline"];}];
          }).config.run.overrideAttrs {
            SSL_CERT_FILE = "${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt";
          };
      }
    );
  };
}
