import { pointResult } from '/rank-grid.mjs';

export const BIAS_RADIUS_METERS = 1000;
const AUTH_ERROR = 'Google отклонил ключ. Проверьте биллинг, включённые API и ограничение по адресу сайта.';
const SERVICE_ERROR = 'Google Places не вернул результаты для этой точки.';
const STOP_CODES = new Set(['PERMISSION_DENIED', 'REQUEST_DENIED', 'RESOURCE_EXHAUSTED', 'OVER_QUERY_LIMIT']);
let mapsLoader;

export function loadGoogleMaps(key, onAuthFailure) {
  if (mapsLoader) return mapsLoader;

  mapsLoader = new Promise((resolve, reject) => {
    const callback = '__localRankGoogleMapsReady';
    const script = document.createElement('script');
    const endpoint = new URL('https://maps.googleapis.com/maps/api/js');
    endpoint.search = new URLSearchParams({ key, v: 'weekly', loading: 'async', callback, language: 'ru' });
    script.src = endpoint;
    script.async = true;
    script.referrerPolicy = 'strict-origin-when-cross-origin';

    const timeout = setTimeout(() => fail('Google Maps не загрузилась. Проверьте соединение и обновите страницу.'), 20_000);

    function fail(message) {
      clearTimeout(timeout);
      script.remove();
      delete window[callback];
      reject(new Error(message));
    }

    window.gm_authFailure = () => {
      fail(AUTH_ERROR);
      onAuthFailure?.(AUTH_ERROR);
    };
    window[callback] = () => {
      clearTimeout(timeout);
      delete window[callback];
      resolve(window.google.maps);
    };
    script.addEventListener('error', () => fail('Google Maps не загрузилась. Обновите страницу и попробуйте снова.'), { once: true });
    document.head.append(script);
  });

  return mapsLoader;
}

export async function createGoogleMap(mapsApi, container, {
  center, onClick, onMove, onZoom, onViewportChange,
  fitPadding = { top: 85, right: 52, bottom: 60, left: 52 },
}) {
  const { Map, OverlayView, Rectangle } = await mapsApi.importLibrary('maps');
  const map = new Map(container, {
    center, zoom: 15, minZoom: 3, maxZoom: 20, gestureHandling: 'cooperative',
    fullscreenControl: false, streetViewControl: false, mapTypeControl: false, clickableIcons: false,
  });
  const zone = new Rectangle({ strokeColor: '#11635c', strokeWeight: 2, fillColor: '#11635c', fillOpacity: 0.1, clickable: false });
  const draft = new Rectangle({ strokeColor: '#11635c', strokeWeight: 1, fillColor: '#11635c', fillOpacity: 0.07, clickable: false });

  class PointOverlay extends OverlayView {
    entries = [];

    onAdd() {
      this.layer = document.createElement('div');
      this.layer.className = 'google-rank-overlay';
      this.getPanes().overlayMouseTarget.append(this.layer);
      this.setEntries(this.entries);
    }

    setEntries(entries) {
      this.entries = entries;
      if (!this.layer) return;
      for (const { element } of entries) {
        if (element instanceof HTMLButtonElement) OverlayView.preventMapHitsAndGesturesFrom(element);
      }
      this.layer.replaceChildren(...entries.map(({ element }) => element));
      this.draw();
    }

    draw() {
      const projection = this.getProjection();
      if (!projection || !this.layer) return;
      for (const { point, element } of this.entries) {
        const pixel = projection.fromLatLngToDivPixel({ lat: point.lat, lng: point.lng });
        if (!pixel) continue;
        element.style.left = `${pixel.x}px`;
        element.style.top = `${pixel.y}px`;
      }
    }

    onRemove() {
      this.layer?.remove();
      this.layer = null;
    }
  }

  const markers = new PointOverlay();
  markers.setMap(map);
  map.addListener('click', ({ latLng }) => { if (latLng) onClick(latLng.toJSON()); });
  map.addListener('mousemove', ({ latLng }) => { if (latLng) onMove(latLng.toJSON()); });
  map.addListener('zoom_changed', onZoom);
  map.addListener('idle', onViewportChange);

  const setRectangle = (rectangle, bounds) => {
    if (bounds) rectangle.setBounds(bounds);
    rectangle.setMap(bounds ? map : null);
  };

  return {
    getCenter: () => map.getCenter()?.toJSON() ?? center,
    getBounds: () => map.getBounds()?.toJSON(),
    getZoom: () => map.getZoom() ?? 15,
    setView: (point, zoom = 15) => { map.moveCamera({ center: point, zoom }); },
    fit: (bounds) => map.fitBounds(bounds, fitPadding),
    setZone: (bounds) => setRectangle(zone, bounds),
    setDraft: (bounds) => setRectangle(draft, bounds),
    setEntries: (entries) => markers.setEntries(entries),
    setDrawing: (drawing) => map.setOptions({ disableDoubleClickZoom: drawing }),
  };
}

export async function createGoogleSearch(mapsApi) {
  const [{ Place, SearchByTextRankPreference }, { Geocoder }] = await Promise.all([
    mapsApi.importLibrary('places'), mapsApi.importLibrary('geocoding'),
  ]);
  const geocoder = new Geocoder();
  const placeRequest = (textQuery, center, fields, maxResultCount) => ({
    textQuery, fields, maxResultCount, language: 'en',
    locationBias: { center, radius: BIAS_RADIUS_METERS },
    rankPreference: SearchByTextRankPreference.RELEVANCE,
    pureServiceAreaBusinessesIncluded: true,
  });

  return {
    async geocode(address) {
      const response = await geocoder.geocode({ address, fulfillOnZeroResults: true });
      return response.results.slice(0, 5).map((result) => ({
        label: result.formatted_address,
        ...result.geometry.location.toJSON(),
      }));
    },

    async findBusinesses(query, center) {
      const fields = ['id', 'displayName', 'formattedAddress', 'attributions'];
      const { places } = await Place.searchByText(placeRequest(query, center, fields, 5));
      return places.map((place) => ({
        label: place.displayName || place.id, address: place.formattedAddress, id: place.id,
        attributions: place.attributions ?? [],
      }));
    },

    async searchAtPoint(point, { keyword, placeId, depth }) {
      const center = { lat: point.lat, lng: point.lng };
      const { places } = await Place.searchByText(placeRequest(keyword, center, ['id'], depth));
      const placeIds = places.map(({ id }) => id);
      const index = placeIds.indexOf(placeId);
      return { ...pointResult(point, index === -1 ? null : index + 1), placeIds };
    },

    async describePlace(id) {
      const place = new Place({ id });
      await place.fetchFields({ fields: ['displayName', 'formattedAddress', 'attributions'] });
      return { label: place.displayName || id, address: place.formattedAddress, attributions: place.attributions ?? [] };
    },
  };
}

export async function checkGrid(points, searchAtPoint, options, onProgress) {
  const results = new Array(points.length);
  let next = 0;
  let completed = 0;
  let stopCode;

  function failure(point, code) {
    const details = typeof code === 'string' && /^[A-Z_]{3,48}$/.test(code) ? ` (${code})` : '';
    return { ...point, status: 'error', rank: null, message: `${SERVICE_ERROR}${details}` };
  }

  async function checkPoints() {
    while (next < points.length) {
      const index = next++;
      const point = points[index];
      try {
        results[index] = stopCode ? failure(point, stopCode) : await searchAtPoint(point, options);
      } catch (error) {
        if (STOP_CODES.has(error?.code)) stopCode = error.code;
        results[index] = failure(point, error?.code);
      }
      onProgress?.(++completed, points.length);
    }
  }

  await Promise.all(Array.from({ length: Math.min(4, points.length) }, checkPoints));
  return results;
}
