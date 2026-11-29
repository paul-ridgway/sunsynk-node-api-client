import nock from "nock";
import { describe, expect, it } from "vitest";
import { Client } from "../src/client";
import { ApiError } from "../src/errors";
import { BASE, PASSWORD, PUBLIC_KEY, USERNAME, mockAuth, ok, setupHttpMocks, tokenResponse } from "./helpers";

setupHttpMocks();

const TOKEN = "endpoint-token";

interface Captured {
  /** Absolute URL exactly as it went over the wire. */
  url?: string;
  method?: string;
  headers?: Record<string, string>;
  scope: nock.Scope;
}

/** nock 15 hands the reply callback a fetch Request; older versions passed the path. */
function record(captured: Captured, args: any[]) {
  const req = args[0];
  if (typeof req === "string") {
    captured.url = BASE + req;
    return;
  }
  captured.url = req.url;
  captured.method = req.method;
  captured.headers = Object.fromEntries(req.headers.entries());
}

/**
 * Mocks one GET that must match the path and the query object exactly and
 * carry the Bearer token. `query` undefined means the request must have no
 * query string at all.
 */
function mockGet(path: string, query: Record<string, string> | undefined, body: unknown, token: string = TOKEN): Captured {
  const captured: Captured = { scope: nock(BASE) };
  let interceptor = nock(BASE, { reqheaders: { authorization: `Bearer ${token}` } }).get(path);
  if (query) {
    interceptor = interceptor.query(query);
  }
  captured.scope = interceptor.reply(200, (...args: any[]) => {
    record(captured, args);
    return body as nock.Body;
  });
  return captured;
}

/** Mocks one GET to any path, for pinning the raw URL the client produces. */
function mockAnyGet(body: unknown = ok(null)): Captured {
  const captured: Captured = { scope: nock(BASE) };
  captured.scope = nock(BASE)
    .get(/.*/)
    .reply(200, (...args: any[]) => {
      record(captured, args);
      return body as nock.Body;
    });
  return captured;
}

function authedClient(token: string = TOKEN): Client {
  mockAuth({ access_token: token });
  return new Client(USERNAME, PASSWORD);
}

/** Runs one call against a catch-all mock and returns the URL that was requested. */
async function requestedUrl(call: (client: Client) => Promise<unknown>): Promise<string | undefined> {
  const client = authedClient();
  const captured = mockAnyGet();
  await call(client);
  expect(captured.scope.isDone()).toBe(true);
  return captured.url;
}

const PLANT_ID = 123456;
const INVERTER_ID = 2207219876;
const INVERTER_SN = "2207219876";
// Midday UTC, so the calendar day is the same in every timezone the tests might run in.
const DATE = new Date("2024-03-09T12:00:00.000Z");

const user = {
  id: 98765,
  nickname: "Sunny",
  avatar: "https://cdn.example.com/avatar/98765.png",
  gender: 0,
  mobile: null,
  createAt: "2022-06-01T08:15:30Z",
  type: null,
  tempUnit: "C",
  company: null,
  userSrc: "sunsynk",
};

const realtime = {
  pac: 2350,
  etoday: 12.4,
  emonth: 310.2,
  eyear: 2890.7,
  etotal: 10432.9,
  income: 1564.9,
  efficiency: 47,
  updateAt: "2024-03-09T11:58:12Z",
  currency: { id: 251, code: "ZAR", text: "R" },
  totalPower: 5,
};

const plants = {
  pageSize: 10,
  pageNumber: 1,
  total: 2,
  infos: [
    {
      id: PLANT_ID,
      name: "Home",
      thumbUrl: "https://cdn.example.com/plant/123456.jpg",
      status: 1,
      address: "1 Solar Street, Cape Town",
      pac: 2350,
      efficiency: 0.47,
      etoday: 12.4,
      etotal: 10432.9,
      updateAt: "2024-03-09T11:58:12Z",
      createAt: "2022-06-01T08:20:00.000+00:00",
      type: 2,
      masterId: 98765,
      share: false,
      plantPermission: ["station.share.cancle"],
      existCamera: false,
    },
    {
      id: 123457,
      name: "Workshop",
      thumbUrl: "",
      status: 0,
      address: "2 Battery Lane, Cape Town",
      pac: 0,
      efficiency: 0,
      etoday: 0,
      etotal: 512.3,
      updateAt: "2024-03-08T17:01:44Z",
      createAt: "2023-01-12T10:00:00.000+00:00",
      type: 2,
      masterId: 98765,
      share: true,
      plantPermission: [],
      existCamera: true,
    },
  ],
};

const flow = {
  custCode: 29,
  meterCode: 0,
  pvPower: 3120,
  battPower: -840,
  gridOrMeterPower: 15,
  loadOrEpsPower: 2265,
  genPower: 0,
  minPower: 0,
  soc: 86,
  pvTo: true,
  toLoad: true,
  toGrid: false,
  toBat: true,
  batTo: false,
  gridTo: true,
  genTo: false,
  minTo: false,
  existsGen: false,
  existsMin: false,
  genOn: false,
  microOn: false,
  existsMeter: false,
  bmsCommFaultFlag: false,
  pv: [
    { power: 1610, toInv: true },
    { power: 1510, toInv: true },
  ],
  existThinkPower: false,
};

const permissions = {
  id: 1,
  name: "Root",
  permission: "root",
  type: 0,
  children: [
    {
      id: 10,
      name: "Plants",
      permission: "station",
      type: 1,
      children: [{ id: 11, name: "View plant", permission: "station.view", type: 2 }],
    },
    { id: 20, name: "Inverters", permission: "inverter", type: 1 },
  ],
};

const eventCount = { warning: 2, fault: 1, updateAt: "2024-03-09T11:50:00Z" };

const inverterCount = { warning: 0, fault: 0, updateAt: "2024-03-09T11:50:00Z", total: 2, normal: 1, offline: 1 };

const inverters = {
  pageSize: 10,
  pageNumber: 1,
  total: 1,
  infos: [
    {
      sn: INVERTER_SN,
      alias: "Garage inverter",
      gsn: "E470123456",
      status: 1,
      type: 2,
      commTypeName: "WIFI",
      custCode: 29,
      version: { masterVer: "3.3.8.3", softVer: "1.5.1.5", hardVer: "", hmiVer: "E.4.2.4", bmsVer: "" },
      model: "",
      equipMode: null,
      pac: 2350,
      etoday: 12.4,
      etotal: 10432.9,
      updateAt: "2024-03-09T11:58:12Z",
      opened: 1,
      plant: { id: PLANT_ID, name: "Home", type: 2, master: null, installer: null, email: null, phone: null },
      gatewayVO: { gsn: "E470123456", status: 2 },
      sunsynkEquip: true,
      protocolIdentifier: "2",
      equipType: 2,
      ratePower: 5000,
    },
  ],
};

const weatherStationProducts = [
  { id: 1, productName: "Ecowitt", icon: "https://cdn.example.com/icons/ecowitt.png", status: null, apiKey: null, appKey: null },
  { id: 2, productName: "Davis", icon: "https://cdn.example.com/icons/davis.png", status: 1, apiKey: "k", appKey: "a" },
];

const checkDevice = { meter: false, battery: true, meteorological: false };

const gridSinglePhase = {
  vip: [{ volt: "236.4", current: "1.2", power: 15 }],
  pac: 15,
  qac: 0,
  fac: 49.98,
  pf: 1,
  status: 1,
  acRealyStatus: 1,
  etodayFrom: "3.1",
  etodayTo: "0.4",
  etotalFrom: "2140.6",
  etotalTo: "318.2",
  limiterPowerArr: [15, 0],
  limiterTotalPower: 15,
};

const gridThreePhase = {
  vip: [
    { volt: "231.0", current: "4.1", power: 940 },
    { volt: "229.7", current: "3.8", power: 870 },
    { volt: "232.5", current: "0.0", power: -12 },
  ],
  pac: 1798,
  qac: 35,
  fac: 50.02,
  pf: 0.98,
  status: 1,
  acRealyStatus: 1,
  etodayFrom: "18.9",
  etodayTo: "6.2",
  etotalFrom: "15230.1",
  etotalTo: "4410.8",
  limiterPowerArr: [940, 870, -12],
  limiterTotalPower: 1798,
};

const plant = {
  id: PLANT_ID,
  name: "Home",
  totalPower: 5,
  thumbUrl: "https://cdn.example.com/plant/123456.jpg",
  joinDate: "2022-06-01T08:20:00Z",
  type: 2,
  status: 1,
  charges: [
    {
      id: 501,
      startRange: "00:00",
      endRange: "24:00",
      price: 2.5,
      type: 1,
      stationId: PLANT_ID,
      createAt: "2022-06-01T08:20:00Z",
    },
  ],
  products: null,
  lon: 18.4241,
  lat: -33.9249,
  address: "1 Solar Street, Cape Town",
  master: { id: 98765, nickname: "Sunny", mobile: null },
  currency: { id: 251, code: "ZAR", text: "R" },
  timezone: { id: 235, code: "Africa/Johannesburg", text: "(UTC+02:00)Harare,Pretoria" },
  realtime,
  createAt: "2022-06-01T08:20:00Z",
  phone: "+27 21 555 0100",
  email: "owner@example.com",
  installer: "Solar Installers Ltd",
  principal: "Sunny",
  plantPermission: ["station.share.cancle"],
  invest: 120000,
};

const generationUse = { load: 14.2, pv: 12.4, batteryCharge: 3.3, gridSell: 0.4 };

const weather = {
  currWea: {
    desc: "Partly cloudy",
    currTemp: "24",
    windSpeed: "5.1",
    windDirection: "SE",
    sunrise: "06:38",
    sunset: "19:07",
    iconUrl: "https://cdn.example.com/weather/02d.png",
    tempMinC: "17",
    tempMaxC: "27",
  },
};

const notices = [{ id: 7, title: "Scheduled maintenance", content: "The API will be unavailable on Sunday.", scope: 1 }];

const dayEnergy = {
  infos: [
    {
      unit: "W",
      records: [
        { time: "00:00", value: "0.0", updateTime: null },
        { time: "12:00", value: "3120.0", updateTime: null },
      ],
      id: null,
      label: "PV",
      groupCode: null,
      name: null,
    },
    {
      unit: "%",
      records: [
        { time: "00:00", value: "62.0", updateTime: null },
        { time: "12:00", value: "86.0", updateTime: null },
      ],
      id: null,
      label: "SOC",
      groupCode: null,
      name: null,
    },
  ],
};

interface EndpointCase {
  name: string;
  call: (client: Client) => Promise<unknown>;
  path: string;
  /** Exact query parameters; undefined when the request must have no query string. */
  query?: Record<string, string>;
  /** Path plus query string exactly as sent, which also pins the parameter order. */
  raw: string;
  data: unknown;
}

const endpoints: EndpointCase[] = [
  {
    name: "getUser",
    call: (c) => c.getUser(),
    path: "/api/v1/user",
    query: { lan: "en" },
    raw: "/api/v1/user?lan=en",
    data: user,
  },
  {
    name: "getPlants",
    call: (c) => c.getPlants(),
    path: "/api/v1/plants",
    query: { page: "1", limit: "10" },
    raw: "/api/v1/plants?page=1&limit=10",
    data: plants,
  },
  {
    name: "getFlow",
    call: (c) => c.getFlow(PLANT_ID, DATE),
    path: `/api/v1/plant/energy/${PLANT_ID}/flow`,
    query: { date: "2024-03-09" },
    raw: `/api/v1/plant/energy/${PLANT_ID}/flow?date=2024-03-09`,
    data: flow,
  },
  {
    name: "getDetailedFlow",
    call: (c) => c.getDetailedFlow(INVERTER_ID),
    path: `/api/v1/inverter/${INVERTER_ID}/flow`,
    raw: `/api/v1/inverter/${INVERTER_ID}/flow`,
    data: flow,
  },
  {
    name: "getPermissions",
    call: (c) => c.getPermissions(),
    path: "/api/v1/permission",
    query: { lan: "en" },
    raw: "/api/v1/permission?lan=en",
    data: permissions,
  },
  {
    name: "getEventCount",
    call: (c) => c.getEventCount(PLANT_ID),
    path: `/api/v1/plant/${PLANT_ID}/eventCount`,
    raw: `/api/v1/plant/${PLANT_ID}/eventCount`,
    data: eventCount,
  },
  {
    name: "getInverterCount",
    call: (c) => c.getInverterCount(PLANT_ID),
    path: `/api/v1/plant/${PLANT_ID}/inverterCount`,
    raw: `/api/v1/plant/${PLANT_ID}/inverterCount`,
    data: inverterCount,
  },
  {
    name: "getInverters",
    call: (c) => c.getInverters(PLANT_ID),
    path: `/api/v1/plant/${PLANT_ID}/inverters`,
    query: { page: "1", limit: "10", status: "-1", sn: "", id: String(PLANT_ID), type: "-2" },
    raw: `/api/v1/plant/${PLANT_ID}/inverters?page=1&limit=10&status=-1&sn=&id=${PLANT_ID}&type=-2`,
    data: inverters,
  },
  {
    name: "getWeatherStationProduct",
    call: (c) => c.getWeatherStationProduct(PLANT_ID),
    path: "/api/v1/getWeatherStationProduct",
    query: { stationId: String(PLANT_ID) },
    raw: `/api/v1/getWeatherStationProduct?stationId=${PLANT_ID}`,
    data: weatherStationProducts,
  },
  {
    name: "getMessagesCount",
    call: (c) => c.getMessagesCount(),
    path: "/api/v1/message/count",
    raw: "/api/v1/message/count",
    data: 7,
  },
  {
    name: "getCheckDevice",
    call: (c) => c.getCheckDevice(PLANT_ID),
    path: `/api/v1/plant/${PLANT_ID}/check/device`,
    query: { stationId: String(PLANT_ID) },
    raw: `/api/v1/plant/${PLANT_ID}/check/device?stationId=${PLANT_ID}`,
    data: checkDevice,
  },
  {
    name: "getGridRealtime (single phase)",
    call: (c) => c.getGridRealtime(INVERTER_SN),
    path: `/api/v1/inverter/grid/${INVERTER_SN}/realtime`,
    query: { sn: INVERTER_SN },
    raw: `/api/v1/inverter/grid/${INVERTER_SN}/realtime?sn=${INVERTER_SN}`,
    data: gridSinglePhase,
  },
  {
    name: "getGridRealtime (three phase)",
    call: (c) => c.getGridRealtime("E3P0012345"),
    path: "/api/v1/inverter/grid/E3P0012345/realtime",
    query: { sn: "E3P0012345" },
    raw: "/api/v1/inverter/grid/E3P0012345/realtime?sn=E3P0012345",
    data: gridThreePhase,
  },
  {
    name: "getRealtimeData",
    call: (c) => c.getRealtimeData(PLANT_ID),
    path: `/api/v1/plant/${PLANT_ID}/realtime`,
    query: { id: String(PLANT_ID) },
    raw: `/api/v1/plant/${PLANT_ID}/realtime?id=${PLANT_ID}`,
    data: realtime,
  },
  {
    name: "getPlant",
    call: (c) => c.getPlant(PLANT_ID),
    path: `/api/v1/plant/${PLANT_ID}`,
    query: { lan: "en", id: String(PLANT_ID) },
    raw: `/api/v1/plant/${PLANT_ID}?lan=en&id=${PLANT_ID}`,
    data: plant,
  },
  {
    name: "getGenerationUse",
    call: (c) => c.getGenerationUse(PLANT_ID),
    path: `/api/v1/plant/energy/${PLANT_ID}/generation/use`,
    raw: `/api/v1/plant/energy/${PLANT_ID}/generation/use`,
    data: generationUse,
  },
  {
    name: "getWeather",
    call: (c) => c.getWeather(DATE, -33.9249, 18.4241),
    path: "/api/v1/weather",
    query: { lan: "en", date: "2024-03-09", lonLat: "-33.9249,18.4241" },
    raw: "/api/v1/weather?lan=en&date=2024-03-09&lonLat=-33.9249,18.4241",
    data: weather,
  },
  {
    name: "getNotices",
    call: (c) => c.getNotices(DATE, 1),
    path: "/api/v1/ss/notices/view",
    query: { date: "2024-03-09", scope: "1" },
    raw: "/api/v1/ss/notices/view?date=2024-03-09&scope=1",
    data: notices,
  },
  {
    name: "getEnergyByDay",
    call: (c) => c.getEnergyByDay(PLANT_ID, DATE),
    path: `/api/v1/plant/energy/${PLANT_ID}/day`,
    query: { lan: "en", date: "2024-03-09", id: String(PLANT_ID) },
    raw: `/api/v1/plant/energy/${PLANT_ID}/day?lan=en&date=2024-03-09&id=${PLANT_ID}`,
    data: dayEnergy,
  },
];

describe("endpoint contract", () => {
  it("covers every public data method on Client", () => {
    const nonData = ["constructor", "setRefreshTokenProvider", "setCredentials"];
    // Members declared `private` in src/client.ts; authBaseUrl is a getter.
    const privateMembers = [
      "isTokenExpired",
      "unwrap",
      "encodePathSegment",
      "authBaseUrl",
      "getPublicKey",
      "encryptPassword",
      "updateTokens",
      "doUpdateTokens",
      "signTokenRequest",
      "storeTokens",
      "getTokenWithCredentials",
      "getTokenWithRefreshToken",
    ];
    const all = Object.getOwnPropertyNames(Client.prototype);
    const dataMethods = all.filter((name) => !nonData.includes(name) && !privateMembers.includes(name)).sort();
    const covered = Array.from(new Set(endpoints.map((e) => e.name.split(" ")[0]))).sort();

    // Every excluded name must really exist, so a stale exclusion cannot hide a method.
    expect([...nonData, ...privateMembers].filter((name) => !all.includes(name))).toEqual([]);
    expect(covered).toEqual(dataMethods);
    expect(dataMethods).toHaveLength(18);
  });

  it.each(endpoints)("$name sends GET $raw", async ({ call, path, query, raw }) => {
    const client = authedClient();
    const api = mockGet(path, query, ok(null));

    await call(client);

    expect(api.scope.isDone()).toBe(true);
    expect(api.method).toBe("GET");
    expect(api.url).toBe(BASE + raw);
    expect(nock.pendingMocks()).toEqual([]);
  });

  it.each(endpoints)("$name sends the access token as a Bearer header", async ({ call, path, query }) => {
    const client = authedClient("a-different-token");
    const api = mockGet(path, query, ok(null), "a-different-token");

    await call(client);

    expect(api.scope.isDone()).toBe(true);
    expect(api.headers?.authorization).toBe("Bearer a-different-token");
  });

  it.each(endpoints)("$name returns the envelope's data field unchanged", async ({ call, path, query, data }) => {
    const client = authedClient();
    const api = mockGet(path, query, ok(data));

    expect(await call(client)).toStrictEqual(data);
    expect(api.scope.isDone()).toBe(true);
  });

  it.each(endpoints)("$name rejects when the server answers 500", async ({ call }) => {
    const client = authedClient();
    nock(BASE).get(/.*/).reply(500, { code: 500, msg: "Internal Server Error", success: false });

    await expect(call(client)).rejects.toMatchObject({
      name: "AxiosError",
      message: "Request failed with status code 500",
      response: { status: 500, data: { code: 500, msg: "Internal Server Error", success: false } },
    });
  });

  it.each(endpoints)("$name rejects with the network error when the connection fails", async ({ call, path, query }) => {
    const client = authedClient();
    let interceptor = nock(BASE).get(path);
    if (query) {
      interceptor = interceptor.query(query);
    }
    const api = interceptor.replyWithError(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }));

    await expect(call(client)).rejects.toMatchObject({ isAxiosError: true, message: "socket hang up", code: "ECONNRESET" });
    expect(api.isDone()).toBe(true);
  });

  it("rejects on a 404 without retrying or re-authenticating", async () => {
    const client = authedClient();
    const api = nock(BASE).get("/api/v1/message/count").reply(404, { code: 404, msg: "Not Found", success: false });

    await expect(client.getMessagesCount()).rejects.toMatchObject({
      name: "AxiosError",
      message: "Request failed with status code 404",
      response: { status: 404 },
    });
    expect(api.isDone()).toBe(true);
    expect(nock.pendingMocks()).toEqual([]);
  });
});

describe("getPlants", () => {
  it("defaults to page 1 with a limit of 10", async () => {
    expect(await requestedUrl((c) => c.getPlants())).toBe(`${BASE}/api/v1/plants?page=1&limit=10`);
  });

  it("sends an overridden page and keeps the default limit", async () => {
    const client = authedClient();
    const api = mockGet("/api/v1/plants", { page: "3", limit: "10" }, ok(plants));

    await client.getPlants(3);

    expect(api.scope.isDone()).toBe(true);
  });

  it("sends an overridden page and limit", async () => {
    const client = authedClient();
    const api = mockGet("/api/v1/plants", { page: "2", limit: "50" }, ok(plants));

    await client.getPlants(2, 50);

    expect(api.scope.isDone()).toBe(true);
    expect(api.url).toBe(`${BASE}/api/v1/plants?page=2&limit=50`);
  });

  it("sends an overridden limit and keeps the default page", async () => {
    expect(await requestedUrl((c) => c.getPlants(undefined, 25))).toBe(`${BASE}/api/v1/plants?page=1&limit=25`);
  });

  it("falls back to the defaults when undefined is passed explicitly", async () => {
    expect(await requestedUrl((c) => c.getPlants(undefined, undefined))).toBe(`${BASE}/api/v1/plants?page=1&limit=10`);
  });

  it("returns the paged list with its plant infos", async () => {
    const client = authedClient();
    mockGet("/api/v1/plants", { page: "1", limit: "10" }, ok(plants));

    const result = await client.getPlants();

    expect(result.total).toBe(2);
    expect(result.infos.map((p) => p.id)).toEqual([PLANT_ID, 123457]);
  });

  it("returns createAt and updateAt as the strings the API sends, matching their declared type", async () => {
    const client = authedClient();
    mockGet("/api/v1/plants", { page: "1", limit: "10" }, ok(plants));

    const result = await client.getPlants();
    const createAt: string = result.infos[0].createAt;
    const updateAt: string = result.infos[0].updateAt;

    expect(createAt).toBe("2022-06-01T08:20:00.000+00:00");
    expect(updateAt).toBe("2024-03-09T11:58:12Z");
  });
});

describe("getInverters", () => {
  const path = `/api/v1/plant/${PLANT_ID}/inverters`;
  const defaults = { page: "1", limit: "10", status: "-1", sn: "", id: String(PLANT_ID), type: "-2" };

  it("defaults to page 1, limit 10, status -1, empty sn and type -2", async () => {
    expect(await requestedUrl((c) => c.getInverters(PLANT_ID))).toBe(
      `${BASE}${path}?page=1&limit=10&status=-1&sn=&id=${PLANT_ID}&type=-2`
    );
  });

  it.each([
    { param: "page", call: (c: Client) => c.getInverters(PLANT_ID, 4), query: { ...defaults, page: "4" } },
    { param: "limit", call: (c: Client) => c.getInverters(PLANT_ID, 1, 25), query: { ...defaults, limit: "25" } },
    { param: "status", call: (c: Client) => c.getInverters(PLANT_ID, 1, 10, 1), query: { ...defaults, status: "1" } },
    {
      param: "sn",
      call: (c: Client) => c.getInverters(PLANT_ID, 1, 10, -1, INVERTER_SN),
      query: { ...defaults, sn: INVERTER_SN },
    },
    {
      param: "type",
      call: (c: Client) => c.getInverters(PLANT_ID, 1, 10, -1, "", 2),
      query: { ...defaults, type: "2" },
    },
  ])("sends an overridden $param and leaves the other defaults alone", async ({ call, query }) => {
    const client = authedClient();
    const api = mockGet(path, query, ok(inverters));

    expect(await call(client)).toEqual(inverters);
    expect(api.scope.isDone()).toBe(true);
  });

  it("sends every parameter when all are overridden", async () => {
    const url = await requestedUrl((c) => c.getInverters(PLANT_ID, 2, 5, 0, INVERTER_SN, 3));

    expect(url).toBe(`${BASE}${path}?page=2&limit=5&status=0&sn=${INVERTER_SN}&id=${PLANT_ID}&type=3`);
  });

  it("mirrors the plant id from the path in the id parameter", async () => {
    const client = authedClient();
    const api = mockGet("/api/v1/plant/42/inverters", { ...defaults, id: "42" }, ok(inverters));

    await client.getInverters(42);

    expect(api.scope.isDone()).toBe(true);
  });
});

describe("redundant query parameters that mirror the path", () => {
  it.each([
    {
      name: "getCheckDevice stationId",
      call: (c: Client) => c.getCheckDevice(77),
      raw: "/api/v1/plant/77/check/device?stationId=77",
    },
    {
      name: "getRealtimeData id",
      call: (c: Client) => c.getRealtimeData(77),
      raw: "/api/v1/plant/77/realtime?id=77",
    },
    { name: "getPlant id", call: (c: Client) => c.getPlant(77), raw: "/api/v1/plant/77?lan=en&id=77" },
    {
      name: "getEnergyByDay id",
      call: (c: Client) => c.getEnergyByDay(77, DATE),
      raw: "/api/v1/plant/energy/77/day?lan=en&date=2024-03-09&id=77",
    },
    {
      name: "getGridRealtime sn",
      call: (c: Client) => c.getGridRealtime("SN77"),
      raw: "/api/v1/inverter/grid/SN77/realtime?sn=SN77",
    },
  ])("$name follows the path value", async ({ call, raw }) => {
    expect(await requestedUrl(call)).toBe(BASE + raw);
  });

  it("getWeatherStationProduct sends the plant id only as stationId", async () => {
    expect(await requestedUrl((c) => c.getWeatherStationProduct(77))).toBe(
      `${BASE}/api/v1/getWeatherStationProduct?stationId=77`
    );
  });
});

describe("lan parameter", () => {
  it.each([
    { name: "getUser", call: (c: Client) => c.getUser() },
    { name: "getPermissions", call: (c: Client) => c.getPermissions() },
    { name: "getPlant", call: (c: Client) => c.getPlant(PLANT_ID) },
    { name: "getWeather", call: (c: Client) => c.getWeather(DATE, 1, 2) },
    { name: "getEnergyByDay", call: (c: Client) => c.getEnergyByDay(PLANT_ID, DATE) },
  ])("$name sends lan=en as the first parameter", async ({ call }) => {
    const url = new URL((await requestedUrl(call)) as string);

    expect(url.searchParams.getAll("lan")).toEqual(["en"]);
    expect(url.search.startsWith("?lan=en")).toBe(true);
  });

  it.each([
    { name: "getPlants", call: (c: Client) => c.getPlants() },
    { name: "getFlow", call: (c: Client) => c.getFlow(PLANT_ID, DATE) },
    { name: "getDetailedFlow", call: (c: Client) => c.getDetailedFlow(INVERTER_ID) },
    { name: "getEventCount", call: (c: Client) => c.getEventCount(PLANT_ID) },
    { name: "getInverterCount", call: (c: Client) => c.getInverterCount(PLANT_ID) },
    { name: "getInverters", call: (c: Client) => c.getInverters(PLANT_ID) },
    { name: "getWeatherStationProduct", call: (c: Client) => c.getWeatherStationProduct(PLANT_ID) },
    { name: "getMessagesCount", call: (c: Client) => c.getMessagesCount() },
    { name: "getCheckDevice", call: (c: Client) => c.getCheckDevice(PLANT_ID) },
    { name: "getGridRealtime", call: (c: Client) => c.getGridRealtime(INVERTER_SN) },
    { name: "getRealtimeData", call: (c: Client) => c.getRealtimeData(PLANT_ID) },
    { name: "getGenerationUse", call: (c: Client) => c.getGenerationUse(PLANT_ID) },
    { name: "getNotices", call: (c: Client) => c.getNotices(DATE, 1) },
  ])("$name does not send lan", async ({ call }) => {
    const url = new URL((await requestedUrl(call)) as string);

    expect(url.searchParams.has("lan")).toBe(false);
  });

  it("uses the client's private _lan value", async () => {
    const client = authedClient();
    (client as any)._lan = "de";
    const api = mockGet("/api/v1/user", { lan: "de" }, ok(user));

    await client.getUser();

    expect(api.scope.isDone()).toBe(true);
  });
});

describe("date formatting", () => {
  const dated = [
    {
      name: "getFlow",
      call: (c: Client, d: Date) => c.getFlow(PLANT_ID, d),
      raw: (day: string) => `/api/v1/plant/energy/${PLANT_ID}/flow?date=${day}`,
    },
    {
      name: "getWeather",
      call: (c: Client, d: Date) => c.getWeather(d, 1.5, 2.5),
      raw: (day: string) => `/api/v1/weather?lan=en&date=${day}&lonLat=1.5,2.5`,
    },
    {
      name: "getNotices",
      call: (c: Client, d: Date) => c.getNotices(d, 2),
      raw: (day: string) => `/api/v1/ss/notices/view?date=${day}&scope=2`,
    },
    {
      name: "getEnergyByDay",
      call: (c: Client, d: Date) => c.getEnergyByDay(PLANT_ID, d),
      raw: (day: string) => `/api/v1/plant/energy/${PLANT_ID}/day?lan=en&date=${day}&id=${PLANT_ID}`,
    },
  ];

  it.each(dated)("$name formats the date as zero-padded YYYY-MM-DD", async ({ call, raw }) => {
    const url = await requestedUrl((c) => call(c, new Date("2024-01-05T12:00:00.000Z")));

    expect(url).toBe(BASE + raw("2024-01-05"));
  });

  it.each(dated)("$name drops the time of day", async ({ call, raw }) => {
    const url = await requestedUrl((c) => call(c, new Date("2023-12-31T23:59:59.999Z")));

    expect(url).toBe(BASE + raw("2023-12-31"));
  });

  // The date comes from toISOString(), so it is the UTC calendar day. A caller
  // east of Greenwich asking for "today" shortly after local midnight gets the
  // previous day's data; west of Greenwich in the evening, the next day's.
  it.each(dated)("$name sends the previous day for a Date just after midnight at UTC+2", async ({ call, raw }) => {
    const url = await requestedUrl((c) => call(c, new Date("2024-01-15T00:30:00+02:00")));

    expect(url).toBe(BASE + raw("2024-01-14"));
  });

  it.each(dated)("$name sends the next day for a Date late in the evening at UTC-5", async ({ call, raw }) => {
    const url = await requestedUrl((c) => call(c, new Date("2024-02-29T22:00:00-05:00")));

    expect(url).toBe(BASE + raw("2024-03-01"));
  });

  it("uses the UTC day even when the process timezone puts the Date on another local day", async () => {
    const originalTz = process.env.TZ;
    process.env.TZ = "Pacific/Auckland";
    try {
      const localMidnight = new Date(2024, 5, 15, 0, 30, 0);
      expect(localMidnight.getDate()).toBe(15);

      const url = await requestedUrl((c) => c.getFlow(PLANT_ID, localMidnight));

      expect(url).toBe(`${BASE}/api/v1/plant/energy/${PLANT_ID}/flow?date=2024-06-14`);
    } finally {
      if (originalTz === undefined) {
        delete process.env.TZ;
      } else {
        process.env.TZ = originalTz;
      }
    }
  });

  it.each(dated)("$name throws a RangeError for an invalid Date without making any request", async ({ call }) => {
    const auth = mockAuth();
    const client = new Client(USERNAME, PASSWORD);
    const api = mockAnyGet();

    await expect(call(client, new Date("not a date"))).rejects.toBeInstanceOf(RangeError);
    expect(api.scope.isDone()).toBe(false);
    expect(auth.scope.isDone()).toBe(false);
  });

  // toISOString() switches to a signed six-digit year outside 0000-9999.
  it("sends an expanded year verbatim for dates beyond year 9999", async () => {
    const url = await requestedUrl((c) => c.getNotices(new Date(Date.UTC(10000, 0, 1)), 1));

    expect(url).toBe(`${BASE}/api/v1/ss/notices/view?date=+010000-01-01&scope=1`);
  });
});

describe("getWeather", () => {
  // The parameter is named lonLat, which suggests "longitude,latitude", but the
  // method takes (date, lat, lon) and writes them in that order, so latitude
  // goes first.
  it("sends the second argument (lat) before the third (lon) in lonLat", async () => {
    const client = authedClient();
    const api = mockGet("/api/v1/weather", { lan: "en", date: "2024-03-09", lonLat: "51.5074,-0.1278" }, ok(weather));

    expect(await client.getWeather(DATE, 51.5074, -0.1278)).toEqual(weather);
    expect(api.scope.isDone()).toBe(true);
  });

  it("separates the coordinates with a literal comma", async () => {
    const url = await requestedUrl((c) => c.getWeather(DATE, -26.2041, 28.0473));

    expect(url).toBe(`${BASE}/api/v1/weather?lan=en&date=2024-03-09&lonLat=-26.2041,28.0473`);
  });

  it("sends integer and zero coordinates without decimals", async () => {
    const url = await requestedUrl((c) => c.getWeather(DATE, 0, 10));

    expect(url).toBe(`${BASE}/api/v1/weather?lan=en&date=2024-03-09&lonLat=0,10`);
  });

  it("sends NaN coordinates verbatim", async () => {
    const url = await requestedUrl((c) => c.getWeather(DATE, NaN, NaN));

    expect(url).toBe(`${BASE}/api/v1/weather?lan=en&date=2024-03-09&lonLat=NaN,NaN`);
  });
});

describe("getNotices", () => {
  it.each([0, 1, -1])("sends scope %d", async (scope) => {
    const client = authedClient();
    const api = mockGet("/api/v1/ss/notices/view", { date: "2024-03-09", scope: String(scope) }, ok(notices));

    expect(await client.getNotices(DATE, scope)).toEqual(notices);
    expect(api.scope.isDone()).toBe(true);
  });
});

describe("getGridRealtime", () => {
  it("returns one vip entry for a single-phase inverter", async () => {
    const client = authedClient();
    mockGet(`/api/v1/inverter/grid/${INVERTER_SN}/realtime`, { sn: INVERTER_SN }, ok(gridSinglePhase));

    const grid = await client.getGridRealtime(INVERTER_SN);

    expect(grid.vip).toEqual([{ volt: "236.4", current: "1.2", power: 15 }]);
    expect(grid.fac).toBe(49.98);
  });

  it("returns three vip entries in phase order for a three-phase inverter", async () => {
    const client = authedClient();
    mockGet(`/api/v1/inverter/grid/${INVERTER_SN}/realtime`, { sn: INVERTER_SN }, ok(gridThreePhase));

    const grid = await client.getGridRealtime(INVERTER_SN);

    expect(grid.vip).toHaveLength(3);
    expect(grid.vip.map((p) => p.volt)).toEqual(["231.0", "229.7", "232.5"]);
    expect(grid.vip.map((p) => p.power)).toEqual([940, 870, -12]);
    expect(grid.limiterPowerArr).toEqual([940, 870, -12]);
  });

  it("leaves voltage and current as the strings the API sends", async () => {
    const client = authedClient();
    mockGet(`/api/v1/inverter/grid/${INVERTER_SN}/realtime`, { sn: INVERTER_SN }, ok(gridSinglePhase));

    const grid = await client.getGridRealtime(INVERTER_SN);

    expect(typeof grid.vip[0].volt).toBe("string");
    expect(typeof grid.vip[0].current).toBe("string");
    expect(typeof grid.vip[0].power).toBe("number");
  });
});

// Serial numbers are caller-supplied strings, so the client passes them through
// encodeURIComponent before putting them in the path or the query.
describe("values that need URL encoding", () => {
  const specials = [
    { label: "a hash", sn: "a#frag", encoded: "a%23frag" },
    { label: "a question mark", sn: "a?b", encoded: "a%3Fb" },
    { label: "an ampersand and equals sign", sn: "A&B=C", encoded: "A%26B%3DC" },
    { label: "a slash", sn: "12/34", encoded: "12%2F34" },
    { label: "a percent sign", sn: "a%20b", encoded: "a%2520b" },
    { label: "a plus", sn: "a+b", encoded: "a%2Bb" },
    { label: "a space", sn: "SN 12", encoded: "SN%2012" },
    { label: "non-ASCII characters", sn: "ü1-日本", encoded: "%C3%BC1-%E6%97%A5%E6%9C%AC" },
    { label: "every special character at once", sn: "#?&/%+ ü", encoded: "%23%3F%26%2F%25%2B%20%C3%BC" },
    { label: "an injected query parameter", sn: "A&type=5 x", encoded: "A%26type%3D5%20x" },
    { label: "a dot-segment traversal", sn: "../../user?lan=en#", encoded: "..%2F..%2Fuser%3Flan%3Den%23" },
    { label: "the oauth/token auth path", sn: "oauth/token", encoded: "oauth%2Ftoken" },
    { label: "the oauth/token/new auth path", sn: "oauth/token/new", encoded: "oauth%2Ftoken%2Fnew" },
    { label: "the anonymous/publicKey auth path", sn: "anonymous/publicKey", encoded: "anonymous%2FpublicKey" },
  ];

  it.each(specials)("the fixture for $label is what encodeURIComponent produces", ({ sn, encoded }) => {
    expect(encodeURIComponent(sn)).toBe(encoded);
  });

  describe("getGridRealtime serial number", () => {
    it.each(specials)("encodes $label in both the path and the sn parameter", async ({ sn, encoded }) => {
      const url = await requestedUrl((c) => c.getGridRealtime(sn));

      expect(url).toBe(`${BASE}/api/v1/inverter/grid/${encoded}/realtime?sn=${encoded}`);

      // The serial number stays one path segment and one query value.
      const parsed = new URL(url as string);
      expect(parsed.pathname).toBe(`/api/v1/inverter/grid/${encoded}/realtime`);
      expect(parsed.pathname.split("/")).toHaveLength(7);
      expect(decodeURIComponent(parsed.pathname.split("/")[5])).toBe(sn);
      expect(parsed.search).toBe(`?sn=${encoded}`);
      expect(Array.from(parsed.searchParams.keys())).toEqual(["sn"]);
      expect(parsed.hash).toBe("");
    });

    it.each(specials)("authenticates and sends the Bearer token for $label", async ({ sn, encoded }) => {
      const auth = mockAuth({ access_token: TOKEN });
      const client = new Client(USERNAME, PASSWORD);
      const api = mockAnyGet(ok(gridSinglePhase));

      expect(await client.getGridRealtime(sn)).toEqual(gridSinglePhase);

      expect(auth.scope.isDone()).toBe(true);
      expect(api.scope.isDone()).toBe(true);
      expect(api.url).toBe(`${BASE}/api/v1/inverter/grid/${encoded}/realtime?sn=${encoded}`);
      expect(api.headers?.authorization).toBe(`Bearer ${TOKEN}`);
      expect(nock.pendingMocks()).toEqual([]);
    });

    it("matches an exact nock path and decoded query for a serial number full of special characters", async () => {
      const client = authedClient();
      const api = mockGet(
        "/api/v1/inverter/grid/%23%3F%26%2F%25%2B%20%C3%BC/realtime",
        { sn: "#?&/%+ ü" },
        ok(gridSinglePhase)
      );

      expect(await client.getGridRealtime("#?&/%+ ü")).toEqual(gridSinglePhase);
      expect(api.scope.isDone()).toBe(true);
      expect(api.url).toBe(
        `${BASE}/api/v1/inverter/grid/%23%3F%26%2F%25%2B%20%C3%BC/realtime?sn=%23%3F%26%2F%25%2B%20%C3%BC`
      );
    });

    it("sends an empty serial number as an empty path segment and empty sn", async () => {
      expect(await requestedUrl((c) => c.getGridRealtime(""))).toBe(`${BASE}/api/v1/inverter/grid//realtime?sn=`);
    });
  });

  describe("getInverters sn filter", () => {
    const rawFor = (encoded: string) =>
      `/api/v1/plant/${PLANT_ID}/inverters?page=1&limit=10&status=-1&sn=${encoded}&id=${PLANT_ID}&type=-2`;

    it.each(specials)("encodes $label in the sn parameter", async ({ sn, encoded }) => {
      const url = await requestedUrl((c) => c.getInverters(PLANT_ID, 1, 10, -1, sn));

      expect(url).toBe(BASE + rawFor(encoded));

      // Nothing leaks out of the sn value into the path or the other parameters.
      const parsed = new URL(url as string);
      expect(parsed.pathname).toBe(`/api/v1/plant/${PLANT_ID}/inverters`);
      expect(parsed.hash).toBe("");
      expect(Array.from(parsed.searchParams.entries())).toEqual([
        ["page", "1"],
        ["limit", "10"],
        ["status", "-1"],
        ["sn", sn],
        ["id", String(PLANT_ID)],
        ["type", "-2"],
      ]);
    });

    it.each(specials)("authenticates and sends the Bearer token for $label", async ({ sn, encoded }) => {
      const auth = mockAuth({ access_token: TOKEN });
      const client = new Client(USERNAME, PASSWORD);
      const api = mockAnyGet(ok(inverters));

      expect(await client.getInverters(PLANT_ID, 1, 10, -1, sn)).toEqual(inverters);

      expect(auth.scope.isDone()).toBe(true);
      expect(api.scope.isDone()).toBe(true);
      expect(api.url).toBe(BASE + rawFor(encoded));
      expect(api.headers?.authorization).toBe(`Bearer ${TOKEN}`);
      expect(nock.pendingMocks()).toEqual([]);
    });

    it("matches nock's exact decoded query for an sn filter full of special characters", async () => {
      const client = authedClient();
      const api = mockGet(
        `/api/v1/plant/${PLANT_ID}/inverters`,
        { page: "1", limit: "10", status: "-1", sn: "#?&/%+ ü", id: String(PLANT_ID), type: "-2" },
        ok(inverters)
      );

      expect(await client.getInverters(PLANT_ID, 1, 10, -1, "#?&/%+ ü")).toEqual(inverters);
      expect(api.scope.isDone()).toBe(true);
    });
  });

  // encodeURIComponent rejects a lone surrogate, and the URL is built before the request starts.
  it.each([
    { name: "getGridRealtime", call: (c: Client) => c.getGridRealtime("SN\uD800") },
    { name: "getInverters", call: (c: Client) => c.getInverters(PLANT_ID, 1, 10, -1, "SN\uD800") },
  ])("$name rejects with a URIError for a lone surrogate without making any request", async ({ call }) => {
    const auth = mockAuth();
    const client = new Client(USERNAME, PASSWORD);
    const api = mockAnyGet();

    await expect(call(client)).rejects.toBeInstanceOf(URIError);
    expect(api.scope.isDone()).toBe(false);
    expect(auth.scope.isDone()).toBe(false);
  });

  it("matches a plain serial number through nock's exact query matching when it contains a dash and dot", async () => {
    const client = authedClient();
    const api = mockGet("/api/v1/inverter/grid/SN-12.34_A/realtime", { sn: "SN-12.34_A" }, ok(gridSinglePhase));

    expect(await client.getGridRealtime("SN-12.34_A")).toEqual(gridSinglePhase);
    expect(api.scope.isDone()).toBe(true);
  });

  it.each([
    { label: "NaN", id: NaN, raw: "/api/v1/plant/NaN?lan=en&id=NaN" },
    { label: "a fractional id", id: 1.5, raw: "/api/v1/plant/1.5?lan=en&id=1.5" },
    { label: "a negative id", id: -1, raw: "/api/v1/plant/-1?lan=en&id=-1" },
    { label: "a large id in exponent form", id: 1e21, raw: "/api/v1/plant/1e+21?lan=en&id=1e+21" },
  ])("sends $label verbatim as a plant id with no validation", async ({ id, raw }) => {
    expect(await requestedUrl((c) => c.getPlant(id))).toBe(BASE + raw);
  });

  it("sends a string passed at runtime as a plant id straight into the path", async () => {
    const url = await requestedUrl((c) => c.getEventCount("12/../99" as unknown as number));

    // The URL parser resolves the dot segment, so this hits plant 99's eventCount.
    expect(url).toBe(`${BASE}/api/v1/plant/99/eventCount`);
  });
});

/** Runs a call that is expected to reject and returns what it rejected with. */
async function rejection(promise: Promise<unknown>): Promise<any> {
  return promise.then(
    (value) => {
      throw new Error(`Expected a rejection but resolved with ${JSON.stringify(value)}`);
    },
    (error) => error
  );
}

// A success:false envelope on a 200 is an API-level failure and surfaces as an ApiError.
describe("unsuccessful or empty envelopes", () => {
  it.each(endpoints)("$name throws ApiError for success:false with null data", async ({ call, path, query }) => {
    const auth = mockAuth({ access_token: TOKEN });
    const client = new Client(USERNAME, PASSWORD);
    const api = mockGet(path, query, { code: 102, msg: "No Permissions", success: false, data: null });

    const error = await rejection(call(client));

    expect(error).toBeInstanceOf(ApiError);
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("ApiError");
    expect(error.message).toBe("No Permissions");
    expect(error.code).toBe(102);
    expect(error.isAxiosError).toBeUndefined();
    // One token exchange and one request: no retry and no re-authentication.
    expect(auth.scope.isDone()).toBe(true);
    expect(api.scope.isDone()).toBe(true);
    expect(nock.pendingMocks()).toEqual([]);
  });

  it.each(endpoints)("$name throws ApiError for success:false even when data is populated", async ({ call, path, query, data }) => {
    const client = authedClient();
    const api = mockGet(path, query, { code: 500, msg: "Partial", success: false, data });

    const error = await rejection(call(client));

    expect(error).toBeInstanceOf(ApiError);
    expect(error.name).toBe("ApiError");
    expect(error.message).toBe("Partial");
    expect(error.code).toBe(500);
    expect(api.scope.isDone()).toBe(true);
    expect(nock.pendingMocks()).toEqual([]);
  });

  it.each(endpoints)("$name falls back to 'Request failed' when a success:false envelope has no msg", async ({ call, path, query, data }) => {
    const client = authedClient();
    const api = mockGet(path, query, { code: 7, success: false, data });

    const error = await rejection(call(client));

    expect(error).toBeInstanceOf(ApiError);
    expect(error.name).toBe("ApiError");
    expect(error.message).toBe("Request failed");
    expect(error.code).toBe(7);
    expect(api.scope.isDone()).toBe(true);
  });

  it.each([
    { label: "an empty msg", body: { code: 9, msg: "", success: false, data: null }, message: "Request failed", code: 9 },
    { label: "a null msg", body: { code: 9, msg: null, success: false, data: null }, message: "Request failed", code: 9 },
    { label: "no msg, code or data", body: { success: false }, message: "Request failed", code: undefined },
    { label: "a code of 0", body: { code: 0, msg: "Nope", success: false, data: 5 }, message: "Nope", code: 0 },
    { label: "the msg 'Success'", body: { code: 0, msg: "Success", success: false, data: 5 }, message: "Success", code: 0 },
  ])("throws ApiError for a success:false envelope with $label", async ({ body, message, code }) => {
    const client = authedClient();
    mockGet("/api/v1/message/count", undefined, body);

    const error = await rejection(client.getMessagesCount());

    expect(error).toBeInstanceOf(ApiError);
    expect(error.name).toBe("ApiError");
    expect(error.message).toBe(message);
    expect(error.code).toBe(code);
    expect("code" in error).toBe(true);
  });

  it("keeps the session after an ApiError and serves the next call with the same token", async () => {
    const auth = mockAuth({ access_token: TOKEN });
    const client = new Client(USERNAME, PASSWORD);
    mockGet("/api/v1/message/count", undefined, { code: 102, msg: "No Permissions", success: false, data: null });
    const second = mockGet("/api/v1/message/count", undefined, ok(4));

    await expect(client.getMessagesCount()).rejects.toBeInstanceOf(ApiError);
    // mockAuth registers a single exchange, so a re-authentication here would fail the call.
    expect(await client.getMessagesCount()).toBe(4);

    expect(auth.scope.isDone()).toBe(true);
    expect(second.scope.isDone()).toBe(true);
    expect(nock.pendingMocks()).toEqual([]);
  });

  it.each(endpoints)("$name returns data normally from an envelope with no success field", async ({ call, path, query, data }) => {
    const client = authedClient();
    const api = mockGet(path, query, { code: 0, msg: "Success", data });

    expect(await call(client)).toStrictEqual(data);
    expect(api.scope.isDone()).toBe(true);
  });

  it("returns data when there is no success field, whatever code and msg say", async () => {
    const client = authedClient();
    mockGet("/api/v1/message/count", undefined, { code: 102, msg: "No Permissions", data: 6 });

    await expect(client.getMessagesCount()).resolves.toBe(6);
  });

  it("only treats a literal false as failure, not other falsy success values", async () => {
    const client = authedClient();
    mockGet("/api/v1/message/count", undefined, { code: 1, msg: "Odd", success: null, data: 1 });
    mockGet("/api/v1/message/count", undefined, { code: 1, msg: "Odd", success: 0, data: 2 });

    expect(await client.getMessagesCount()).toBe(1);
    expect(await client.getMessagesCount()).toBe(2);
  });

  it.each(endpoints)("$name resolves to null when a success:true envelope has null data", async ({ call, path, query }) => {
    const client = authedClient();
    mockGet(path, query, ok(null));

    await expect(call(client)).resolves.toBeNull();
  });

  it("resolves to undefined when the envelope has no data field", async () => {
    const client = authedClient();
    mockGet("/api/v1/message/count", undefined, { code: 0, msg: "Success", success: true });

    await expect(client.getMessagesCount()).resolves.toBeUndefined();
  });

  it("resolves to undefined when the body is not an envelope at all", async () => {
    const client = authedClient();
    mockGet("/api/v1/message/count", undefined, "<html>maintenance</html>");

    await expect(client.getMessagesCount()).resolves.toBeUndefined();
  });

  it("returns falsy data values as they are", async () => {
    const client = authedClient();
    mockGet("/api/v1/message/count", undefined, ok(0));
    mockGet("/api/v1/getWeatherStationProduct", { stationId: "1" }, ok([]));

    expect(await client.getMessagesCount()).toBe(0);
    expect(await client.getWeatherStationProduct(1)).toEqual([]);
  });
});

describe("default request headers", () => {
  const USER_AGENT =
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

  it("configures the browser-like headers on the axios instance", () => {
    const defaults = (new Client(USERNAME, PASSWORD) as any)._client.defaults;

    expect(defaults.headers["User-Agent"]).toBe(USER_AGENT);
    expect(defaults.headers["Accept"]).toBe("application/json, text/plain, */*");
    expect(defaults.headers["Accept-Language"]).toBe("en-US,en;q=0.9");
    expect(defaults.headers["Content-Type"]).toBe("application/json");
  });

  it("sends User-Agent, Accept and Accept-Language on a data request", async () => {
    const client = authedClient();
    const api = nock(BASE, {
      reqheaders: {
        "user-agent": USER_AGENT,
        accept: "application/json, text/plain, */*",
        "accept-language": "en-US,en;q=0.9",
        authorization: `Bearer ${TOKEN}`,
      },
    })
      .get("/api/v1/message/count")
      .reply(200, ok(3));

    expect(await client.getMessagesCount()).toBe(3);
    expect(api.isDone()).toBe(true);
  });

  it("sends Content-Type application/json even though the GET has no body", async () => {
    const client = authedClient();
    const api = mockGet("/api/v1/message/count", undefined, ok(3));

    await client.getMessagesCount();

    expect(api.headers?.["content-type"]).toBe("application/json");
    expect(api.headers?.["user-agent"]).toBe(USER_AGENT);
    expect(api.headers?.["accept"]).toBe("application/json, text/plain, */*");
    expect(api.headers?.["accept-language"]).toBe("en-US,en;q=0.9");
  });

  it("does not match when the Bearer token differs from the one issued", async () => {
    const client = authedClient("issued-token");
    const wrong = mockGet("/api/v1/message/count", undefined, ok(3), "some-other-token");

    // nock 15 answers an unmatched request with a 501 rather than a connection error.
    await expect(client.getMessagesCount()).rejects.toMatchObject({ response: { status: 501 } });
    expect(wrong.scope.isDone()).toBe(false);
  });
});

describe("base URL and session reuse", () => {
  it("uses https://api.sunsynk.net by default", () => {
    expect((new Client(USERNAME, PASSWORD) as any)._client.defaults.baseURL).toBe("https://api.sunsynk.net");
  });

  it.each([
    { label: "with a trailing slash", base: "https://eu.example.test/" },
    { label: "without a trailing slash", base: "https://eu.example.test" },
  ])("sends data requests to a custom base URL $label", async ({ base }) => {
    mockAuth({ access_token: TOKEN }, "https://eu.example.test");
    const api = nock("https://eu.example.test", { reqheaders: { authorization: `Bearer ${TOKEN}` } })
      .get(`/api/v1/plant/${PLANT_ID}/realtime`)
      .query({ id: String(PLANT_ID) })
      .reply(200, ok(realtime));
    const client = new Client(USERNAME, PASSWORD, undefined, base);

    expect(await client.getRealtimeData(PLANT_ID)).toEqual(realtime);
    expect(api.isDone()).toBe(true);
  });

  it("keeps a path prefix from the base URL in front of /api/v1", async () => {
    mockAuth({ access_token: TOKEN }, "https://proxy.example.test/sunsynk");
    const api = nock("https://proxy.example.test", { reqheaders: { authorization: `Bearer ${TOKEN}` } })
      .get("/sunsynk/api/v1/message/count")
      .reply(200, ok(1));
    const client = new Client(USERNAME, PASSWORD, undefined, "https://proxy.example.test/sunsynk/");

    expect(await client.getMessagesCount()).toBe(1);
    expect(api.isDone()).toBe(true);
  });

  it("authenticates once and reuses the token across different endpoints", async () => {
    const auth = mockAuth({ access_token: TOKEN });
    const client = new Client(USERNAME, PASSWORD);
    const first = mockGet("/api/v1/user", { lan: "en" }, ok(user));
    const second = mockGet("/api/v1/plants", { page: "1", limit: "10" }, ok(plants));
    const third = mockGet(`/api/v1/plant/energy/${PLANT_ID}/generation/use`, undefined, ok(generationUse));

    expect(await client.getUser()).toEqual(user);
    expect(await client.getPlants()).toEqual(plants);
    expect(await client.getGenerationUse(PLANT_ID)).toEqual(generationUse);

    // mockAuth registers a single token exchange; a second one would have hit
    // the disabled network and rejected.
    expect(auth.scope.isDone()).toBe(true);
    expect(first.scope.isDone() && second.scope.isDone() && third.scope.isDone()).toBe(true);
    expect(nock.pendingMocks()).toEqual([]);
  });

  it("makes exactly one request per call", async () => {
    const client = authedClient();
    let hits = 0;
    nock(BASE)
      .get("/api/v1/message/count")
      .times(2)
      .reply(200, () => {
        hits += 1;
        return ok(hits);
      });

    expect(await client.getMessagesCount()).toBe(1);
    expect(hits).toBe(1);
  });

  it("shares one token exchange between concurrent first calls", async () => {
    // Offer three of each auth request so that an exchange per call would be served and counted.
    let keyFetches = 0;
    let tokenRequests = 0;
    nock(BASE)
      .get("/anonymous/publicKey")
      .query(true)
      .times(3)
      .reply(200, () => {
        keyFetches += 1;
        return ok(PUBLIC_KEY);
      });
    nock(BASE)
      .post("/oauth/token/new")
      .times(3)
      .reply(200, () => {
        tokenRequests += 1;
        return tokenResponse({ access_token: `${TOKEN}-${tokenRequests}` });
      });
    const client = new Client(USERNAME, PASSWORD);
    const first = mockGet(`/api/v1/plant/${PLANT_ID}/eventCount`, undefined, ok(eventCount), `${TOKEN}-1`);
    const second = mockGet(`/api/v1/plant/${PLANT_ID}/inverterCount`, undefined, ok(inverterCount), `${TOKEN}-1`);
    const third = mockGet("/api/v1/message/count", undefined, ok(7), `${TOKEN}-1`);

    const results = await Promise.all([
      client.getEventCount(PLANT_ID),
      client.getInverterCount(PLANT_ID),
      client.getMessagesCount(),
    ]);

    expect(results).toEqual([eventCount, inverterCount, 7]);
    expect(keyFetches).toBe(1);
    expect(tokenRequests).toBe(1);
    expect(first.scope.isDone() && second.scope.isDone() && third.scope.isDone()).toBe(true);
    expect([first, second, third].map((c) => c.headers?.authorization)).toEqual([
      `Bearer ${TOKEN}-1`,
      `Bearer ${TOKEN}-1`,
      `Bearer ${TOKEN}-1`,
    ]);
  });

  it("starts a fresh token exchange for a later call after a shared one failed", async () => {
    const failedKey = nock(BASE).get("/anonymous/publicKey").query(true).reply(503, { code: 503, msg: "Unavailable", success: false });
    const client = new Client(USERNAME, PASSWORD);

    const failures = await Promise.all([
      rejection(client.getEventCount(PLANT_ID)),
      rejection(client.getMessagesCount()),
    ]);

    // Both callers get the one shared failure; only one key fetch was registered.
    expect(failures.map((e) => [e.name, e.message, e.code, e.status])).toEqual([
      ["AuthenticationError", "Unavailable", 503, 503],
      ["AuthenticationError", "Unavailable", 503, 503],
    ]);
    expect(failedKey.isDone()).toBe(true);

    const auth = mockAuth({ access_token: TOKEN });
    const api = mockGet("/api/v1/message/count", undefined, ok(2));

    expect(await client.getMessagesCount()).toBe(2);
    expect(auth.scope.isDone()).toBe(true);
    expect(api.scope.isDone()).toBe(true);
    expect(nock.pendingMocks()).toEqual([]);
  });

  it("serves concurrent calls to different endpoints with their own payloads", async () => {
    const client = authedClient();
    // Hold a token already, so this is about the data requests alone.
    mockGet("/api/v1/message/count", undefined, ok(0));
    await client.getMessagesCount();

    mockGet(`/api/v1/plant/${PLANT_ID}/eventCount`, undefined, ok(eventCount));
    mockGet(`/api/v1/plant/${PLANT_ID}/inverterCount`, undefined, ok(inverterCount));
    mockGet(`/api/v1/plant/${PLANT_ID}/check/device`, { stationId: String(PLANT_ID) }, ok(checkDevice));

    const results = await Promise.all([
      client.getEventCount(PLANT_ID),
      client.getInverterCount(PLANT_ID),
      client.getCheckDevice(PLANT_ID),
    ]);

    expect(results).toEqual([eventCount, inverterCount, checkDevice]);
    expect(nock.pendingMocks()).toEqual([]);
  });
});
