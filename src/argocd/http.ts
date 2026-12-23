export interface HttpResponse<T> {
  status: number;
  headers: Headers;
  body: T;
}

type SearchParams = Record<string, string | number | boolean | undefined | null> | null;

const MAX_ERROR_TEXT = 500;

export class ArgoCDHttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
    this.name = 'ArgoCDHttpError';
  }
}

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

// ArgoCD reports {"error": "...", "message": "..."} for plain requests and
// {"error": {"message": "..."}} for streams. Anything else, such as a proxy's
// HTML page, is passed on as shortened text.
const errorDetail = (text: string): string => {
  const body = parseJson(text) as { message?: unknown; error?: unknown } | null | undefined;
  const nested = (body?.error as { message?: unknown } | null | undefined)?.message;
  const detail = [body?.message, nested, body?.error].find((v) => typeof v === 'string' && v);
  return ((detail as string | undefined) ?? text.trim()).slice(0, MAX_ERROR_TEXT);
};

const errorMessage = (
  response: Response,
  init: RequestInit | undefined,
  url: URL,
  detail: string
): string => {
  const status = [response.status, response.statusText].filter(Boolean).join(' ');
  const summary = `ArgoCD API error: ${status} on ${init?.method ?? 'GET'} ${url.pathname}`;
  return detail ? `${summary}: ${detail}` : summary;
};

export class HttpClient {
  public readonly baseUrl: string;
  public readonly apiToken: string;
  public readonly headers: Record<string, string>;

  constructor(baseUrl: string, apiToken: string) {
    this.baseUrl = baseUrl;
    this.apiToken = apiToken;
    this.headers = {
      Authorization: `Bearer ${this.apiToken}`,
      'Content-Type': 'application/json'
    };
  }

  private async fetchResponse(
    url: string,
    params?: SearchParams,
    init?: RequestInit
  ): Promise<Response> {
    const urlObject = this.absUrl(url);
    if (params) {
      Object.entries(params).forEach(([key, value]) => {
        urlObject.searchParams.set(key, value?.toString() || '');
      });
    }
    const response = await fetch(urlObject, {
      ...init,
      headers: { ...init?.headers, ...this.headers }
    });
    if (!response.ok) {
      const body = await response.text().catch(() => '');
      const message = errorMessage(response, init, urlObject, errorDetail(body));
      throw new ArgoCDHttpError(response.status, message);
    }
    return response;
  }

  private async request<R>(
    url: string,
    params?: SearchParams,
    init?: RequestInit
  ): Promise<HttpResponse<R>> {
    const response = await this.fetchResponse(url, params, init);
    const text = await response.text();
    const body = parseJson(text);
    if (body === undefined) {
      const detail = `response is not JSON: ${text.trim().slice(0, MAX_ERROR_TEXT)}`;
      throw new Error(errorMessage(response, init, this.absUrl(url), detail));
    }
    return {
      status: response.status,
      headers: response.headers,
      body: body as R
    };
  }

  private async requestStream<R>(
    url: string,
    params?: SearchParams,
    cb?: (chunk: R) => void,
    init?: RequestInit
  ) {
    const response = await this.fetchResponse(url, params, init);
    const handleLine = (line: string) => {
      if (!line.trim()) return;
      const json = JSON.parse(line);
      // The status is already sent when a stream fails midway, so ArgoCD
      // reports the failure as a line of its own.
      if (json.error) {
        const detail = `stream failed: ${errorDetail(line)}`;
        throw new Error(errorMessage(response, init, this.absUrl(url), detail));
      }
      cb?.(json.result);
    };
    const reader = response.body?.getReader();
    if (!reader) {
      throw new Error('response body is not readable');
    }
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        handleLine(line);
      }
    }
    handleLine(buffer + decoder.decode());
  }

  absUrl(url: string): URL {
    if (url.startsWith('http://') || url.startsWith('https://')) {
      return new URL(url);
    }
    return new URL(url, this.baseUrl);
  }

  async get<R>(url: string, params?: SearchParams): Promise<HttpResponse<R>> {
    const response = await this.request<R>(url, params);
    return response;
  }

  async getStream<R>(url: string, params?: SearchParams, cb?: (chunk: R) => void): Promise<void> {
    await this.requestStream<R>(url, params, cb);
  }

  async post<T, R>(url: string, params?: SearchParams, body?: T): Promise<HttpResponse<R>> {
    const response = await this.request<R>(url, params, {
      method: 'POST',
      body: body ? JSON.stringify(body) : undefined
    });
    return response;
  }

  async put<T, R>(url: string, params?: SearchParams, body?: T): Promise<HttpResponse<R>> {
    const response = await this.request<R>(url, params, {
      method: 'PUT',
      body: body ? JSON.stringify(body) : undefined
    });
    return response;
  }

  async delete<R>(url: string, params?: SearchParams): Promise<HttpResponse<R>> {
    const response = await this.request<R>(url, params, {
      method: 'DELETE'
    });
    return response;
  }
}
