import axios from 'axios';
import Logger from 'bunyan';
import tzlookup from 'tz-lookup';
interface ZipDetails {
  latitude: string;
  longitude: string;
  city: string;
  state: string;
  postal_code: string;
  country_code: string;
}
import { getLogger } from '../service/loggingService';

const ZIPCODEBASE_URL = 'https://app.zipcodebase.com/api/v1/search';

export class ZipCodeProxy {
  apiKey: string;
  countryCode: string;
  logger: Logger;

  constructor(apiKey: string, countryCode: string) {
    this.logger = getLogger('Zip Code Proxy');
    this.apiKey = apiKey;
    this.countryCode = countryCode;
  }

  getDetails = async (zipCode: string) => {
    let res;
    try {
      res = await axios.get<{ results?: Record<string, ZipDetails[]> }>(
        `${ZIPCODEBASE_URL}?codes=${encodeURIComponent(zipCode)}`,
        { headers: { apiKey: this.apiKey }, timeout: 10_000 },
      );
    } catch (error) {
      const status = axios.isAxiosError(error) ? error.response?.status : null;
      throw new Error(
        status
          ? `postal lookup service returned HTTP ${status}`
          : 'postal lookup service unavailable',
      );
    }

    const zipCodeDetails = res.data.results?.[zipCode]?.find(
      (r) => r.country_code.toUpperCase() === this.countryCode.toUpperCase(),
    );

    if (!zipCodeDetails) throw new Error('Postal code not found');
    const timezone = tzlookup(
      Number(zipCodeDetails.latitude),
      Number(zipCodeDetails.longitude),
    );

    this.logger.info(`Zip code details for ${zipCode}`, zipCodeDetails);

    return { ...zipCodeDetails, timezone };
  };
}
