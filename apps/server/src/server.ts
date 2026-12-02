import * as Console from "effect/Console";
import * as EventLoopMonitor from "./observability/EventLoopMonitor.ts";
import * as Observability from "./observability/Observability.ts";
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeHttp from "node:http";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentHttpApi } from "@madar/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter, HttpServer, FetchHttpClient } from "effect/http";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as ServerConfig from "./config.ts";
import * as ServerHttp from "./http.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as ServerOwnership from "./serverOwnership.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as AuthHttp from "./auth/http.ts";
import * as RouterHttp from "./routers/http.ts";
import * as RouterApi from "./routers/RouterApi.ts";
import * as RouterSecureSetup from "./routers/RouterSecureSetup.ts";
import * as RouterDiscovery from "./routers/RouterDiscovery.ts";
import * as VoucherHttp from "./vouchers/http.ts";
import * as VoucherService from "./vouchers/VoucherService.ts";
import * as VoucherStore from "./vouchers/VoucherStore.ts";
import * as VoucherFieldStore from "./vouchers/VoucherFieldStore.ts";
import * as VoucherSnapshotSync from "./vouchers/VoucherSnapshotSync.ts";
import * as VoucherSnapshotReader from "./vouchers/VoucherSnapshotReader.ts";
import * as RouterFtp from "./routers/RouterFtp.ts";
import * as RouterSftp from "./routers/RouterSftp.ts";
import * as ReplayMarkers from "./auth/replayMarkers.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import {
  guardHttpResponseWriteErrors,
  rejectRequestsUntilServing,
} from "./httpResponseErrorGuard.ts";
import {
  acceptsPrivateNetworkConnection,
  issueHeadlessServeAccessInfo,
  formatHeadlessServeOutput,
  formatHostForUrl,
} from "./startupAccess.ts";
import { makePersistedServerRuntimeState } from "./serverRuntimeState.ts";
import * as ProcessRunner from "./processRunner.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as NetService from "@madar/shared/Net";
import * as ServiceLauncherClient from "./cloud/serviceLauncherClient.ts";
const HTTP_PREEMPTIVE_SHUTDOWN_GRACE_MS = 0;
const layerHttpServer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    return NodeHttpServer.layer(
      () => {
        const server = rejectRequestsUntilServing(
          guardHttpResponseWriteErrors(NodeHttp.createServer()),
        );
        if (config.privateNetworkOnly) {
          server.on("connection", (socket) => {
            if (!acceptsPrivateNetworkConnection(socket)) {
              socket.destroy();
            }
          });
        }
        return server;
      },
      {
        host: config.host ?? "127.0.0.1",
        port: config.port,
        gracefulShutdownTimeout: HTTP_PREEMPTIVE_SHUTDOWN_GRACE_MS,
      },
    );
  }),
);

const layerServerEnvironment = ServerEnvironment.layer.pipe(Layer.provide(ServerSecretStore.layer));
const layerAuth = EnvironmentAuth.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerConfig),
  Layer.provide(layerServerEnvironment),
  Layer.provide(ServerSecretStore.layer),
);
const layerRoutes = Layer.mergeAll(
  HttpApiBuilder.layer(EnvironmentHttpApi).pipe(
    Layer.provide(AuthHttp.layer),
    Layer.provide(
      Layer.merge(
        RouterHttp.layer,
        VoucherHttp.layer.pipe(
          Layer.provide(
            Layer.merge(
              VoucherService.layer.pipe(
                Layer.provideMerge(
                  VoucherSnapshotSync.layer.pipe(
                    Layer.provide(
                      Layer.mergeAll(
                        RouterFtp.layer,
                        RouterSftp.layer,
                        VoucherSnapshotReader.layer,
                      ),
                    ),
                  ),
                ),
                Layer.provideMerge(VoucherStore.layer),
              ),
              VoucherFieldStore.layer,
            ),
          ),
        ),
      ).pipe(
        Layer.provide(
          Layer.merge(
            RouterDiscovery.layer,
            RouterSecureSetup.layer.pipe(Layer.provideMerge(RouterApi.layer)),
          ),
        ),
      ),
    ),
    Layer.provide(ServerHttp.layerServerEnvironmentHttpApi),
    Layer.provide(AuthHttp.layerAuthenticatedAuth),
  ),
  ServerHttp.layerStaticAndDevRoute,
).pipe(
  Layer.provide(ServerHttp.layerBrowserApiCors),
  Layer.provide(ServerHttp.layerHttpCompression),
);
const layerServer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const ownership = yield* ServerOwnership.acquireServerOwnership(config.serverRuntimeStatePath);
    const listening = Layer.effectDiscard(
      Effect.gen(function* () {
        const server = yield* HttpServer.HttpServer;
        const launcher = yield* ServiceLauncherClient.ServiceLauncherClient;
        yield* launcher.prepareTrial;
        if (typeof server.address !== "string" && "port" in server.address) {
          const state = yield* makePersistedServerRuntimeState({
            config,
            port: server.address.port,
            serviceManaged: launcher.managed,
          });
          yield* ownership.publish(state);
        }
        if (config.startupPresentation === "headless") {
          const access = yield* issueHeadlessServeAccessInfo();
          yield* Console.log(formatHeadlessServeOutput(access));
        } else if (config.mode !== "desktop") {
          const auth = yield* EnvironmentAuth.EnvironmentAuth;
          const base =
            config.devUrl?.toString() ??
            `http://${formatHostForUrl(config.host ?? "127.0.0.1")}:${config.port}`;
          const target = yield* auth.issueStartupPairingUrl(base);
          yield* Console.log(`  pairingUrl: ${target}`);
          if (!config.noBrowser) {
            const launcher = yield* ExternalLauncher.ExternalLauncher;
            yield* launcher.launchBrowser(target).pipe(
              Effect.withTracerEnabled(false),
              Effect.catch(() => Effect.logInfo("Open the pairing URL above in your browser.")),
            );
          }
        }
        yield* Effect.logInfo("Madar server ready");
      }),
    );
    return Layer.merge(listening, ReplayMarkers.layer).pipe(
      Layer.provideMerge(HttpRouter.serve(layerRoutes)),
      Layer.provideMerge(layerHttpServer),
      Layer.provide(layerAuth),
      Layer.provide(layerServerEnvironment),
      Layer.provide(ServerSecretStore.layer),
      Layer.provide(ServiceLauncherClient.layer),
      Layer.provide(ExternalLauncher.layer),
      Layer.provide(ProcessRunner.layer),
      Layer.provide(NetService.layer),
      Layer.provide(EventLoopMonitor.layer.pipe(Layer.provideMerge(Observability.layer))),
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(NodeServices.layer),
    );
  }),
).pipe(Layer.provide(ProcessRunner.layer));
export const runServer = Layer.launch(layerServer);
