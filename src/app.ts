import { EufyWrapper } from './model/eufyWrapper';
import { startDashboard } from './service/dashboard';
import { ZIPCODEBASE_API_KEY, ZIP_CODE, COUNTRY_CODE } from './config/env';
import { connectRing } from './model/ringWrapper';
import { MatterWrapper } from './model/matterWrapper';
import { KasaWrapper } from './model/tpLinkWrapper';
import { ZipCodeProxy } from './model/zipCodeProxy';
import { WeatherProxy } from './model/weatherProxy';
import { DeviceCacheService } from './service/deviceCacheService';
import { TriggerService } from './service/triggerService';
import { LocationCacheService } from './service/locationCacheService';
import { ApiService } from './service/apiService';
import { EcoFlowWrapper } from './model/ecoflowWrapper';
import tzlookup from 'tz-lookup';
import { SwitchLockService } from './service/switchLockService';

type WeatherLocation = {
  latitude: string;
  longitude: string;
  timezone: string;
  postalCode: string;
  city: string;
  state: string;
  countryCode: string;
};

let weatherStarted = false;
let locationRetryMs = 60_000;

function startWeather(triggers: TriggerService, details: WeatherLocation) {
  if (weatherStarted) return;
  weatherStarted = true;
  const {
    latitude,
    longitude,
    timezone,
    postalCode,
    city,
    state,
    countryCode,
  } = details;
  triggers.setSolarLocation(Number(latitude), Number(longitude));
  const weather = new WeatherProxy({ timezone });
  const locationCache = new LocationCacheService(triggers);
  async function update() {
    try {
      const weatherInfo = await weather.getDetails(latitude, longitude);
      const cacheUpdate = {
        latitude,
        longitude,
        city,
        state,
        postalCode,
        countryCode,
        utcOffsetSeconds: weatherInfo.utc_offset_seconds,
        sunrise: weatherInfo.daily.sunrise[0],
        sunset: weatherInfo.daily.sunset[0],
        currentWeather: {
          temperature: weatherInfo.current_weather.temperature,
          windspeed: weatherInfo.current_weather.windspeed,
        },
      };

      await locationCache.updateLocation(cacheUpdate);
    } catch {
      console.error('Weather update failed');
    } finally {
      setTimeout(update, 60000);
    }
  }
  void update();
}

const deviceCache = new DeviceCacheService();
const eufy = new EufyWrapper(deviceCache);
const pollEufy = async () => {
  try {
    await eufy.refresh();
  } catch {
    console.error('Eufy refresh failed');
  } finally {
    setTimeout(pollEufy, 15 * 60_000).unref();
  }
};
void pollEufy();
const kasa = new KasaWrapper(deviceCache);
const matter = new MatterWrapper();
const ecoflow = new EcoFlowWrapper();
const triggers = new TriggerService(deviceCache, [kasa], matter, ecoflow);
const switchLocks = new SwitchLockService(triggers);
void matter
  .start((id) => triggers.bindWalkway(id))
  .catch(() => console.error('Matter controller failed to start'));
new ApiService(triggers, undefined, ecoflow);
let refreshRing = async () => 'Connection unavailable';
startDashboard(
  triggers,
  {
    Eufy: () => eufy.refresh(),
    Kasa: () => kasa.refresh(),
    Ring: () => refreshRing(),
  },
  switchLocks,
);
void connectRing(
  (device) => deviceCache.updateDevice(device),
  (cameraName) =>
    void triggers
      .triggerRingCameraMotion(cameraName)
      .catch((error) =>
        console.error(
          'Motion action failed:',
          error instanceof Error ? error.message : 'unknown error',
        ),
      ),
  (name, lat, lon) => {
    if (name === 'Front Door') {
      triggers.setSolarLocation(lat, lon);
      startWeather(triggers, {
        latitude: String(lat),
        longitude: String(lon),
        timezone: tzlookup(lat, lon),
        postalCode: ZIP_CODE === '0' ? 'home' : ZIP_CODE,
        city: '',
        state: '',
        countryCode: COUNTRY_CODE,
      });
    }
  },
  (refresh) => {
    refreshRing = refresh;
  },
  (sensorName) =>
    void triggers
      .triggerRingMotionSensor(sensorName)
      .catch((error) =>
        console.error(
          'Motion sensor action failed:',
          error instanceof Error ? error.message : 'unknown error',
        ),
      ),
  (id, name) =>
    void triggers
      .triggerRingContactOpen(id, name)
      .catch(() => console.error('Ring contact-open action failed')),
);
async function enableWeather() {
  try {
    const zipCodes = new ZipCodeProxy(ZIPCODEBASE_API_KEY, COUNTRY_CODE);
    const details = await zipCodes.getDetails(ZIP_CODE);
    locationRetryMs = 60_000;
    startWeather(triggers, {
      latitude: String(details.latitude),
      longitude: String(details.longitude),
      timezone: details.timezone,
      postalCode: details.postal_code,
      city: details.city,
      state: details.state,
      countryCode: details.country_code,
    });
  } catch (error) {
    if (weatherStarted) return;
    const reason = error instanceof Error ? error.message : 'unknown error';
    console.error(`Location lookup failed (${reason}).`);
    setTimeout(enableWeather, locationRetryMs).unref();
    locationRetryMs = Math.min(locationRetryMs * 2, 60 * 60_000);
  }
}
if (ZIPCODEBASE_API_KEY && ZIP_CODE !== '0') void enableWeather();
