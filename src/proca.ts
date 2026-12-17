type Header = {
  "Content-Type": string;
  Accept: string;
  Authorization?: string;
};

interface ErrorItem {
  message: string;
}

type ProcaResponse = {
  data?: [key: string];
  errors?: ErrorItem[];
};

// Retry transient failures (API restarting, proxy reload, dropped connection)
// so a short blip doesn't fail the message.
// NOTE: Safe only for idempotent calls!!
// It is unlikely we will have mutations,
// but just in case retry is disabled for them (line 136)
//
// What happens when something fails:
//
// | What fails                     | Handled by                            | Result                       |
// |--------------------------------|---------------------------------------|------------------------------|
// | Proca API blip (502, timeout)  | retry below (~15s)                    | message succeeds, no restart |
// | Proca API down for longer      | @proca/queue dead-letters it,         | retried later                |
// |                                | fail queue TTL sends it back          |                              |
// | RabbitMQ down / reconnecting   | rabbitmq-client auto-reconnect        | waits (1s..30s), no crash    |
// | Channel broken mid-message     | @proca/queue >= 7.1.1 exits(1),       | unacked message redelivered  |
// |                                | systemd restarts (Restart=always)     |                              |
const MAX_ATTEMPTS = 5; // waits 1s, 2s, 4s, 8s between attempts (~15s)
const REQUEST_TIMEOUT = 15_000;
const MAX_RETRY_AFTER = 30_000;
const RETRY_STATUS = new Set([408, 429, 500, 502, 503, 504]);
const RETRY_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
]);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const isTransientError = (error): boolean => {
  if (error?.name === "TimeoutError" || error?.name === "AbortError")
    return true;
  const code = error?.cause?.code || error?.code;
  if (code && (RETRY_CODES.has(code) || code.startsWith("UND_ERR_")))
    return true;
  return error instanceof TypeError && error.message === "fetch failed";
};

const retryDelay = (attempt: number, res?: Response): number => {
  const retryAfter = res?.headers.get("retry-after");
  if (retryAfter) {
    const seconds = Number(retryAfter);
    const ms = Number.isNaN(seconds)
      ? Date.parse(retryAfter) - Date.now()
      : seconds * 1000;
    if (ms > 0) return Math.min(ms, MAX_RETRY_AFTER);
  }
  const base = 1000 * 2 ** (attempt - 1);
  return Math.round(base * (0.8 + Math.random() * 0.4)); // ±20% jitter
};

// returns the last response (ok or not), throws the last error if the network kept failing
const fetchWithRetry = async (
  url: string,
  init: RequestInit,
  operation: string,
  retry: boolean,
): Promise<Response> => {
  const attempts = retry ? MAX_ATTEMPTS : 1;
  for (let attempt = 1; ; attempt++) {
    let res: Response | undefined;
    let reason: string;
    try {
      res = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT),
      });
      if (res.ok || !RETRY_STATUS.has(res.status) || attempt >= attempts)
        return res;
      reason = `network error #${res.status}`;
    } catch (error) {
      if (!isTransientError(error) || attempt >= attempts) throw error;
      reason = error?.cause?.code || error?.name || String(error);
    }
    const delay = retryDelay(attempt, res);
    console.warn(
      `graphQL ${operation}: ${reason}, retry ${attempt}/${attempts - 1} in ${Math.round(delay / 100) / 10}s`,
    );
    await sleep(delay);
  }
};

//export const graphQL: Promise<ProcaResponse> = async (operation, query, options) => {
export async function graphQL(
  operation,
  query,
  options,
): Promise<ProcaResponse> {
  if (!options) options = {};
  if (!options.apiUrl)
    options.apiUrl =
      process.env.REACT_APP_API_URL || "https://api.proca.app/api";

  let data: ProcaResponse = {};
  const headers: Header = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (options.authorization) {
    //    var auth = 'Basic ' + Buffer.from(options.authorization.username + ':' + options.authorization.username.password).toString('base64');
    headers.Authorization = `Basic ${options.authorization}`;
  }
  // console.debug("graphql: ", query, options.variables)
  try {
    const res = await fetchWithRetry(
      options.apiUrl,
      {
        method: "POST",
        referrerPolicy: "no-referrer-when-downgrade",
        headers: headers,
        body: JSON.stringify({
          query: query,
          variables: options.variables,
          operationName: operation || "",
          extensions: options.extensions,
        }),
      },
      operation || "",
      options.retry ?? !/^\s*mutation\b/.test(query),
    );
    if (!res.ok) {
      return {
        errors: [{ message: `network error #${res.status}` }],
      };
    }
    const response = (await res.json()) as any;
    if (response.errors) {
      const toCamel = (s) =>
        s.replace(/([_][a-z])/gi, ($1) => $1.toUpperCase().replace("_", ""));

      response.errors.fields = [];
      response.errors.forEach((error) => {
        const field = error.path?.slice(-1)[0];
        if (!field) return;
        let msg = error.message.split(":");
        if (msg.length === 2) {
          msg = msg[1];
        } else {
          msg = error.message;
        }
        response.errors.fields.push({
          name: toCamel(field),
          message: msg, // error.message,
        });
      });
      data = response;
      return data;
    }
    data = response.data;
  } catch (error) {
    console.error(error);
    return { errors: [{ message: error.toString() }] } as ProcaResponse;
  }
  return data;
}

export const fetchWidget = async (id) => {
  const query = `query widget ($id: Int! ) {
  actionPage (id:$id) {
    id, name, config
  }
}`;

  const data: any = await graphQL("widget", query, {
    variables: { id: parseInt(id, 10) },
  });
  if (!data?.actionPage) throw new Error(JSON.stringify(data));

  if (data?.actionPage?.config)
    data.actionPage.config = JSON.parse(data.actionPage.config);
  return data?.actionPage;
};
export const fetchCampaign = async (id) => {
  const _variables = {};
  const query = `query campaign ($id: Int! ) {
  campaign (id:$id) {
    id, name, title, config, externalId
  }
}`;

  const data: any = await graphQL("campaign", query, {
    variables: { id: parseInt(id, 10) },
  });
  if (!data?.campaign) throw new Error(JSON.stringify(data));

  if (data?.campaign?.config)
    data.campaign.config = JSON.parse(data.campaign.config);
  return data?.campaign;
};
