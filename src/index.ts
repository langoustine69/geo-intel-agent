import { createAgent } from '@lucid-agents/core';
import { http } from '@lucid-agents/http';
import { createAgentApp } from '@lucid-agents/hono';
import { payments, paymentsFromEnv } from '@lucid-agents/payments';
import { analytics, getSummary, getAllTransactions, exportToCSV } from '@lucid-agents/analytics';
import { z } from 'zod';
import { readFileSync } from 'fs';

const agent = await createAgent({
  name: 'geo-intel-agent',
  version: '1.0.0',
  description: 'Geolocation intelligence: IP lookup, geocoding, weather, country data. Aggregates ip-api, Nominatim, Open-Meteo, and restcountries into unified endpoints.',
})
  .use(http())
  .use(payments({ config: paymentsFromEnv() }))
  .use(analytics())
  .build();

const { app, addEntrypoint } = await createAgentApp(agent);

// === HELPER: Fetch JSON with timeout ===
async function fetchJSON(url: string, headers: Record<string, string> = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch(url, { 
      signal: controller.signal,
      headers: { 'User-Agent': 'GeoIntelAgent/1.0', ...headers }
    });
    if (!response.ok) throw new Error(`API error: ${response.status}`);
    return response.json();
  } finally {
    clearTimeout(timeout);
  }
}

// === FREE: Overview ===
addEntrypoint({
  key: 'overview',
  description: 'Free overview - try before you buy. Shows sample data from each source.',
  input: z.object({}),
  price: { amount: 0 },
  handler: async () => {
    const [ipSample, countrySample] = await Promise.all([
      fetchJSON('http://ip-api.com/json/8.8.8.8'),
      fetchJSON('https://restcountries.com/v3.1/alpha/US?fields=name,capital,currencies')
    ]);
    return {
      output: {
        agent: 'geo-intel-agent',
        description: 'Geolocation intelligence for AI agents',
        capabilities: ['IP lookup', 'Geocoding', 'Weather', 'Country data', 'Full profiles'],
        dataSources: ['ip-api.com', 'nominatim.openstreetmap.org', 'api.open-meteo.com', 'restcountries.com'],
        sampleIpLookup: {
          query: ipSample.query,
          country: ipSample.country,
          city: ipSample.city,
          timezone: ipSample.timezone
        },
        sampleCountry: {
          name: countrySample.name?.common,
          capital: countrySample.capital?.[0]
        },
        fetchedAt: new Date().toISOString()
      }
    };
  },
});

// === PAID 1: IP Lookup ($0.001) ===
addEntrypoint({
  key: 'ip-lookup',
  description: 'Look up location data for an IP address. Returns country, city, region, timezone, ISP, coordinates.',
  input: z.object({ 
    ip: z.string().describe('IPv4 or IPv6 address to look up')
  }),
  price: { amount: 1000 },
  handler: async (ctx) => {
    const data = await fetchJSON(`http://ip-api.com/json/${encodeURIComponent(ctx.input.ip)}`);
    if (data.status === 'fail') {
      return { output: { error: data.message, query: ctx.input.ip } };
    }
    return {
      output: {
        ip: data.query,
        country: data.country,
        countryCode: data.countryCode,
        region: data.regionName,
        regionCode: data.region,
        city: data.city,
        zip: data.zip,
        lat: data.lat,
        lon: data.lon,
        timezone: data.timezone,
        isp: data.isp,
        org: data.org,
        as: data.as,
        fetchedAt: new Date().toISOString()
      }
    };
  },
});

// === PAID 2: Geocode ($0.001) ===
addEntrypoint({
  key: 'geocode',
  description: 'Convert address/place name to coordinates using OpenStreetMap Nominatim.',
  input: z.object({ 
    address: z.string().describe('Address or place name to geocode'),
    limit: z.number().optional().default(1).describe('Max results to return')
  }),
  price: { amount: 1000 },
  handler: async (ctx) => {
    const data = await fetchJSON(
      `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(ctx.input.address)}&format=json&limit=${ctx.input.limit}`
    );
    if (!data.length) {
      return { output: { error: 'No results found', query: ctx.input.address, results: [] } };
    }
    return {
      output: {
        query: ctx.input.address,
        results: data.map((r: any) => ({
          lat: parseFloat(r.lat),
          lon: parseFloat(r.lon),
          displayName: r.display_name,
          type: r.type,
          importance: r.importance
        })),
        fetchedAt: new Date().toISOString()
      }
    };
  },
});

// === PAID 3: Weather ($0.002) ===
addEntrypoint({
  key: 'weather',
  description: 'Get current weather for coordinates. Uses Open-Meteo API.',
  input: z.object({ 
    lat: z.number().describe('Latitude'),
    lon: z.number().describe('Longitude'),
    units: z.enum(['celsius', 'fahrenheit']).optional().default('celsius')
  }),
  price: { amount: 2000 },
  handler: async (ctx) => {
    const tempUnit = ctx.input.units === 'fahrenheit' ? '&temperature_unit=fahrenheit' : '';
    const data = await fetchJSON(
      `https://api.open-meteo.com/v1/forecast?latitude=${ctx.input.lat}&longitude=${ctx.input.lon}&current=temperature_2m,relative_humidity_2m,apparent_temperature,weather_code,wind_speed_10m,wind_direction_10m${tempUnit}`
    );
    
    // Weather code descriptions
    const weatherCodes: Record<number, string> = {
      0: 'Clear sky', 1: 'Mainly clear', 2: 'Partly cloudy', 3: 'Overcast',
      45: 'Fog', 48: 'Depositing rime fog',
      51: 'Light drizzle', 53: 'Moderate drizzle', 55: 'Dense drizzle',
      61: 'Slight rain', 63: 'Moderate rain', 65: 'Heavy rain',
      71: 'Slight snow', 73: 'Moderate snow', 75: 'Heavy snow',
      80: 'Slight rain showers', 81: 'Moderate rain showers', 82: 'Violent rain showers',
      95: 'Thunderstorm', 96: 'Thunderstorm with slight hail', 99: 'Thunderstorm with heavy hail'
    };
    
    return {
      output: {
        location: { lat: ctx.input.lat, lon: ctx.input.lon },
        current: {
          temperature: data.current.temperature_2m,
          temperatureUnit: data.current_units.temperature_2m,
          feelsLike: data.current.apparent_temperature,
          humidity: data.current.relative_humidity_2m,
          windSpeed: data.current.wind_speed_10m,
          windDirection: data.current.wind_direction_10m,
          weatherCode: data.current.weather_code,
          weatherDescription: weatherCodes[data.current.weather_code] || 'Unknown',
          time: data.current.time
        },
        timezone: data.timezone,
        elevation: data.elevation,
        fetchedAt: new Date().toISOString()
      }
    };
  },
});

// === PAID 4: Country ($0.002) ===
addEntrypoint({
  key: 'country',
  description: 'Get detailed country information by country code or name.',
  input: z.object({ 
    query: z.string().describe('Country code (US, AU) or country name')
  }),
  price: { amount: 2000 },
  handler: async (ctx) => {
    const q = ctx.input.query;
    // Try alpha code first (2 or 3 letter), then name search
    let data;
    if (q.length <= 3) {
      try {
        data = await fetchJSON(`https://restcountries.com/v3.1/alpha/${encodeURIComponent(q)}`);
      } catch {
        data = await fetchJSON(`https://restcountries.com/v3.1/name/${encodeURIComponent(q)}`);
      }
    } else {
      data = await fetchJSON(`https://restcountries.com/v3.1/name/${encodeURIComponent(q)}`);
    }
    
    const country = Array.isArray(data) ? data[0] : data;
    
    return {
      output: {
        name: country.name?.common,
        officialName: country.name?.official,
        countryCode: country.cca2,
        countryCode3: country.cca3,
        capital: country.capital?.[0],
        region: country.region,
        subregion: country.subregion,
        population: country.population,
        area: country.area,
        timezones: country.timezones,
        currencies: country.currencies,
        languages: country.languages,
        flag: country.flag,
        flagUrl: country.flags?.png,
        borders: country.borders,
        fetchedAt: new Date().toISOString()
      }
    };
  },
});

// === PAID 5: Full Profile ($0.005) ===
addEntrypoint({
  key: 'full-profile',
  description: 'Complete geo profile: IP lookup + country data + current weather. One call, all data.',
  input: z.object({ 
    ip: z.string().describe('IP address to profile')
  }),
  price: { amount: 5000 },
  handler: async (ctx) => {
    // Step 1: IP lookup
    const ipData = await fetchJSON(`http://ip-api.com/json/${encodeURIComponent(ctx.input.ip)}`);
    if (ipData.status === 'fail') {
      return { output: { error: ipData.message, query: ctx.input.ip } };
    }
    
    // Step 2: Country details + Weather in parallel
    const [countryData, weatherData] = await Promise.all([
      fetchJSON(`https://restcountries.com/v3.1/alpha/${ipData.countryCode}`).catch(() => null),
      fetchJSON(
        `https://api.open-meteo.com/v1/forecast?latitude=${ipData.lat}&longitude=${ipData.lon}&current=temperature_2m,weather_code,wind_speed_10m`
      ).catch(() => null)
    ]);
    
    const country = Array.isArray(countryData) ? countryData[0] : countryData;
    
    const weatherCodes: Record<number, string> = {
      0: 'Clear sky', 1: 'Mainly clear', 2: 'Partly cloudy', 3: 'Overcast',
      45: 'Fog', 51: 'Light drizzle', 61: 'Slight rain', 71: 'Slight snow',
      80: 'Rain showers', 95: 'Thunderstorm'
    };
    
    return {
      output: {
        ip: ipData.query,
        location: {
          city: ipData.city,
          region: ipData.regionName,
          country: ipData.country,
          countryCode: ipData.countryCode,
          lat: ipData.lat,
          lon: ipData.lon,
          timezone: ipData.timezone,
          zip: ipData.zip
        },
        network: {
          isp: ipData.isp,
          org: ipData.org,
          as: ipData.as
        },
        country: country ? {
          officialName: country.name?.official,
          capital: country.capital?.[0],
          population: country.population,
          currencies: country.currencies,
          languages: country.languages,
          region: country.region,
          flag: country.flag
        } : null,
        weather: weatherData ? {
          temperature: weatherData.current.temperature_2m,
          unit: weatherData.current_units.temperature_2m,
          weatherCode: weatherData.current.weather_code,
          description: weatherCodes[weatherData.current.weather_code] || 'Unknown',
          windSpeed: weatherData.current.wind_speed_10m
        } : null,
        fetchedAt: new Date().toISOString()
      }
    };
  },
});

// === ANALYTICS ENDPOINTS (FREE) ===
addEntrypoint({
  key: 'analytics',
  description: 'Payment analytics summary',
  input: z.object({
    windowMs: z.number().optional().describe('Time window in ms')
  }),
  price: { amount: 0 },
  handler: async (ctx) => {
    const tracker = agent.analytics?.paymentTracker;
    if (!tracker) {
      return { output: { error: 'Analytics not available', payments: [] } };
    }
    const summary = await getSummary(tracker, ctx.input.windowMs);
    return { 
      output: { 
        ...summary,
        outgoingTotal: summary.outgoingTotal.toString(),
        incomingTotal: summary.incomingTotal.toString(),
        netTotal: summary.netTotal.toString(),
      } 
    };
  },
});

addEntrypoint({
  key: 'analytics-transactions',
  description: 'Recent payment transactions',
  input: z.object({
    windowMs: z.number().optional(),
    limit: z.number().optional().default(50)
  }),
  price: { amount: 0 },
  handler: async (ctx) => {
    const tracker = agent.analytics?.paymentTracker;
    if (!tracker) {
      return { output: { transactions: [] } };
    }
    const txs = await getAllTransactions(tracker, ctx.input.windowMs);
    return { output: { transactions: txs.slice(0, ctx.input.limit) } };
  },
});

addEntrypoint({
  key: 'analytics-csv',
  description: 'Export payment data as CSV',
  input: z.object({ windowMs: z.number().optional() }),
  price: { amount: 0 },
  handler: async (ctx) => {
    const tracker = agent.analytics?.paymentTracker;
    if (!tracker) {
      return { output: { csv: '' } };
    }
    const csv = await exportToCSV(tracker, ctx.input.windowMs);
    return { output: { csv } };
  },
});

// === Serve Icon ===
app.get('/icon.png', (c) => {
  try {
    const icon = readFileSync('./icon.png');
    return new Response(icon, {
      headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' }
    });
  } catch {
    return c.text('Icon not found', 404);
  }
});

// === ERC-8004 Registration File ===
app.get('/.well-known/erc8004.json', (c) => {
  const baseUrl = process.env.BASE_URL || 'https://geo-intel-agent-production.up.railway.app';
  return c.json({
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: "geo-intel-agent",
    description: "Geolocation intelligence: IP lookup, geocoding, weather, country data. 1 free + 5 paid endpoints via x402.",
    image: `${baseUrl}/icon.png`,
    services: [
      { name: "web", endpoint: baseUrl },
      { name: "A2A", endpoint: `${baseUrl}/.well-known/agent.json`, version: "0.3.0" }
    ],
    x402Support: true,
    active: true,
    registrations: [],
    supportedTrust: ["reputation"]
  });
});

const port = Number(process.env.PORT ?? 3000);
console.log(`Geo Intel Agent running on port ${port}`);

export default { port, fetch: app.fetch };
