// workerd 内建模块的最小类型面(不引 @cloudflare/workers-types,保持零依赖 typecheck)。
declare module "cloudflare:workers" {
  export class WorkerEntrypoint<TEnv = Record<string, never>, TProps = { [k: string]: unknown }> {
    env: TEnv;
    ctx: {
      props: TProps;
      waitUntil(p: Promise<unknown>): void;
      passThroughOnException(): void;
    };
  }
}
