import { join } from "node:path";
import { GenerationStore } from "../../../packages/install/src/generation-store.js";
import { PermissionBroker, PluginKernel } from "../../../packages/core/src/index.js";
import { createStorageProvider } from "../../../packages/core/src/plugin-storage.js";
import { createDeclarativeRuntimeAdapter } from "../../../packages/declarative/src/runtime.js";
import { createDeclarativeInstallAssembler } from "./declarative-install.js";
import { activateBuiltinPlugins, installBasePackages } from "./base-packages.js";
import { PluginLibrary, permissionStatePath } from "./plugin-library.js";

export interface InstalledHost {
  readonly kernel: PluginKernel;
  readonly generationId: string;
  readonly snapshotHash: string;
  readonly packages: readonly string[];
  readonly active: readonly string[];
}

export async function loadInstalledKernel(rootDirectory: string): Promise<InstalledHost> {
  const library = new PluginLibrary({ rootDirectory });
  const generationView = await library.verifiedCurrentGeneration();
  const generation = await new GenerationStore(rootDirectory).readGeneration(
    generationView.generationId
  );
  const kernel = new PluginKernel({
    declarativeRuntime: createDeclarativeRuntimeAdapter(),
    permissions: new PermissionBroker({ stateFile: permissionStatePath(rootDirectory) }),
    storage: createStorageProvider(join(rootDirectory, "data"))
  });
  const { findContractsDirectory } = await import("./plugin-kit/test.js");
  const baseManifests = await installBasePackages(kernel, findContractsDirectory());
  await activateBuiltinPlugins(kernel, baseManifests);
  await createDeclarativeInstallAssembler({ kernel, autoGrant: false }).assemble(generationView);

  return {
    kernel,
    generationId: generation.generationId,
    snapshotHash: generation.snapshotHash,
    packages: generationView.packages.map((item) => `${item.id}@${item.version}`),
    active: kernel
      .listPackages()
      .filter((item) => item.state === "active")
      .map((item) => item.id)
  };
}
