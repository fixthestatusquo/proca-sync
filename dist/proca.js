"use strict";
var __awaiter = (this && this.__awaiter) || function (thisArg, _arguments, P, generator) {
    function adopt(value) { return value instanceof P ? value : new P(function (resolve) { resolve(value); }); }
    return new (P || (P = Promise))(function (resolve, reject) {
        function fulfilled(value) { try { step(generator.next(value)); } catch (e) { reject(e); } }
        function rejected(value) { try { step(generator["throw"](value)); } catch (e) { reject(e); } }
        function step(result) { result.done ? resolve(result.value) : adopt(result.value).then(fulfilled, rejected); }
        step((generator = generator.apply(thisArg, _arguments || [])).next());
    });
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.fetchCampaign = exports.fetchWidget = void 0;
exports.graphQL = graphQL;
// Retry transient failures (API restarting, proxy reload, dropped connection)
// so a short blip doesn't fail the message.
// Only queries are retried: they're read-only, so repeating them is safe.
// Mutations are not retried by default (one that timed out may already have
// run, a retry could run it twice). Override with { retry: true | false }.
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
const REQUEST_TIMEOUT = 15000;
const MAX_RETRY_AFTER = 30000;
const RETRY_STATUS = new Set([408, 429, 500, 502, 503, 504]);
const RETRY_CODES = new Set([
    "ECONNRESET",
    "ECONNREFUSED",
    "ETIMEDOUT",
    "ENOTFOUND",
    "EAI_AGAIN",
    "EPIPE",
]);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isTransientError = (error) => {
    var _a;
    if ((error === null || error === void 0 ? void 0 : error.name) === "TimeoutError" || (error === null || error === void 0 ? void 0 : error.name) === "AbortError")
        return true;
    const code = ((_a = error === null || error === void 0 ? void 0 : error.cause) === null || _a === void 0 ? void 0 : _a.code) || (error === null || error === void 0 ? void 0 : error.code);
    if (code && (RETRY_CODES.has(code) || code.startsWith("UND_ERR_")))
        return true;
    return error instanceof TypeError && error.message === "fetch failed";
};
const retryDelay = (attempt, res) => {
    const retryAfter = res === null || res === void 0 ? void 0 : res.headers.get("retry-after");
    if (retryAfter) {
        const seconds = Number(retryAfter);
        const ms = Number.isNaN(seconds)
            ? Date.parse(retryAfter) - Date.now()
            : seconds * 1000;
        if (ms > 0)
            return Math.min(ms, MAX_RETRY_AFTER);
    }
    const base = 1000 * 2 ** (attempt - 1);
    return Math.round(base * (0.8 + Math.random() * 0.4)); // ±20% jitter
};
// returns the last response (ok or not), throws the last error if the network kept failing
const fetchWithRetry = (url, init, operation, retry) => __awaiter(void 0, void 0, void 0, function* () {
    var _a;
    const attempts = retry ? MAX_ATTEMPTS : 1;
    for (let attempt = 1;; attempt++) {
        let res;
        let reason;
        try {
            res = yield fetch(url, Object.assign(Object.assign({}, init), { signal: AbortSignal.timeout(REQUEST_TIMEOUT) }));
            if (res.ok || !RETRY_STATUS.has(res.status) || attempt >= attempts)
                return res;
            reason = `network error #${res.status}`;
        }
        catch (error) {
            if (!isTransientError(error) || attempt >= attempts)
                throw error;
            reason = ((_a = error === null || error === void 0 ? void 0 : error.cause) === null || _a === void 0 ? void 0 : _a.code) || (error === null || error === void 0 ? void 0 : error.name) || String(error);
        }
        const delay = retryDelay(attempt, res);
        console.warn(`graphQL ${operation}: ${reason}, retry ${attempt}/${attempts - 1} in ${Math.round(delay / 100) / 10}s`);
        yield sleep(delay);
    }
});
//export const graphQL: Promise<ProcaResponse> = async (operation, query, options) => {
function graphQL(operation, query, options) {
    return __awaiter(this, void 0, void 0, function* () {
        var _a;
        if (!options)
            options = {};
        if (!options.apiUrl)
            options.apiUrl =
                process.env.REACT_APP_API_URL || "https://api.proca.app/api";
        let data = {};
        const headers = {
            "Content-Type": "application/json",
            Accept: "application/json",
        };
        if (options.authorization) {
            //    var auth = 'Basic ' + Buffer.from(options.authorization.username + ':' + options.authorization.username.password).toString('base64');
            headers.Authorization = `Basic ${options.authorization}`;
        }
        // console.debug("graphql: ", query, options.variables)
        try {
            const res = yield fetchWithRetry(options.apiUrl, {
                method: "POST",
                referrerPolicy: "no-referrer-when-downgrade",
                headers: headers,
                body: JSON.stringify({
                    query: query,
                    variables: options.variables,
                    operationName: operation || "",
                    extensions: options.extensions,
                }),
            }, operation || "", (_a = options.retry) !== null && _a !== void 0 ? _a : !/^\s*mutation\b/.test(query));
            if (!res.ok) {
                return {
                    errors: [{ message: `network error #${res.status}` }],
                };
            }
            const response = (yield res.json());
            if (response.errors) {
                const toCamel = (s) => s.replace(/([_][a-z])/gi, ($1) => $1.toUpperCase().replace("_", ""));
                response.errors.fields = [];
                response.errors.forEach((error) => {
                    var _a;
                    const field = (_a = error.path) === null || _a === void 0 ? void 0 : _a.slice(-1)[0];
                    if (!field)
                        return;
                    let msg = error.message.split(":");
                    if (msg.length === 2) {
                        msg = msg[1];
                    }
                    else {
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
        }
        catch (error) {
            console.error(error);
            return { errors: [{ message: error.toString() }] };
        }
        return data;
    });
}
const fetchWidget = (id) => __awaiter(void 0, void 0, void 0, function* () {
    var _a;
    const query = `query widget ($id: Int! ) {
  actionPage (id:$id) {
    id, name, config
  }
}`;
    const data = yield graphQL("widget", query, {
        variables: { id: parseInt(id, 10) },
    });
    if (!(data === null || data === void 0 ? void 0 : data.actionPage))
        throw new Error(JSON.stringify(data));
    if ((_a = data === null || data === void 0 ? void 0 : data.actionPage) === null || _a === void 0 ? void 0 : _a.config)
        data.actionPage.config = JSON.parse(data.actionPage.config);
    return data === null || data === void 0 ? void 0 : data.actionPage;
});
exports.fetchWidget = fetchWidget;
const fetchCampaign = (id) => __awaiter(void 0, void 0, void 0, function* () {
    var _a;
    const _variables = {};
    const query = `query campaign ($id: Int! ) {
  campaign (id:$id) {
    id, name, title, config, externalId
  }
}`;
    const data = yield graphQL("campaign", query, {
        variables: { id: parseInt(id, 10) },
    });
    if (!(data === null || data === void 0 ? void 0 : data.campaign))
        throw new Error(JSON.stringify(data));
    if ((_a = data === null || data === void 0 ? void 0 : data.campaign) === null || _a === void 0 ? void 0 : _a.config)
        data.campaign.config = JSON.parse(data.campaign.config);
    return data === null || data === void 0 ? void 0 : data.campaign;
});
exports.fetchCampaign = fetchCampaign;
