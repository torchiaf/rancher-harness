import fs from 'node:fs';

const SA_DIR = '/var/run/secrets/kubernetes.io/serviceaccount';

type Kind = 'configmaps' | 'secrets';

/**
 * Minimal in-cluster Kubernetes API client for the two objects the harness keeps its settings in.
 * Authenticates with the pod's ServiceAccount token; the cluster CA must be trusted through NODE_EXTRA_CA_CERTS
 * (the Helm chart sets it to the ServiceAccount's ca.crt).
 */
export class KubernetesClient {
  readonly namespace: string;
  readonly #base: string;
  readonly #token: () => string;
  readonly #fetch: typeof fetch;

  constructor({ namespace, base, token, fetch: fetchImpl = globalThis.fetch }: { namespace?: string; base?: string; token?: () => string; fetch?: typeof fetch } = {}) {
    this.namespace = namespace || process.env.RANCHER_HARNESS_NAMESPACE || KubernetesClient.#read(`${ SA_DIR }/namespace`);
    this.#base = base || `https://${ process.env.KUBERNETES_SERVICE_HOST }:${ process.env.KUBERNETES_SERVICE_PORT || 443 }`;
    // Re-read on every call: kubelet rotates projected ServiceAccount tokens.
    this.#token = token || (() => KubernetesClient.#read(`${ SA_DIR }/token`));
    this.#fetch = fetchImpl;
  }

  /** The object's data (Secret values decoded), or null when it does not exist. */
  async getData(kind: Kind, name: string): Promise<Record<string, string> | null> {
    const res = await this.#request('GET', kind, name);

    if (res.status === 404) return null;
    const body = await KubernetesClient.#json(res, kind, name);
    const data = (body.data || {}) as Record<string, string>;

    return kind === 'secrets' ? Object.fromEntries(Object.entries(data).map(([k, v]) => [k, Buffer.from(v, 'base64').toString('utf8')])) : data;
  }

  /** JSON merge patch of the object's data: a `null` value removes the key. */
  async patchData(kind: Kind, name: string, data: Record<string, string | null>): Promise<void> {
    const encoded = kind === 'secrets' ?
      Object.fromEntries(Object.entries(data).map(([k, v]) => [k, v === null ? null : Buffer.from(v, 'utf8').toString('base64')])) :
      data;
    const res = await this.#request('PATCH', kind, name, JSON.stringify({ data: encoded }), 'application/merge-patch+json');

    await KubernetesClient.#json(res, kind, name);
  }

  #request(method: string, kind: Kind, name: string, body?: string, type?: string): Promise<Response> {
    return this.#fetch(`${ this.#base }/api/v1/namespaces/${ encodeURIComponent(this.namespace) }/${ kind }/${ encodeURIComponent(name) }`, {
      method,
      body,
      headers: { authorization: `Bearer ${ this.#token() }`, accept: 'application/json', ...(type ? { 'content-type': type } : {}) },
      signal: AbortSignal.timeout(15_000)
    });
  }

  static async #json(res: Response, kind: Kind, name: string): Promise<Record<string, unknown>> {
    const body = await res.json().catch(() => ({})) as Record<string, unknown>;

    if (!res.ok) throw new Error(`Kubernetes ${ kind }/${ name }: HTTP ${ res.status } ${ (body.message as string) || res.statusText }`);

    return body;
  }

  static #read(file: string): string {
    return fs.readFileSync(file, 'utf8').trim();
  }
}
