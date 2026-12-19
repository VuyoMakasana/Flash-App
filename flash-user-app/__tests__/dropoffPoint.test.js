/**
 * FI-278: the pure rules for where an order is delivered.
 */
import {
  CITY_CONTEXT, hasCity, geocodeQuery, toPoint, savedAddressPoint,
  savedAddressText, matchSavedAddress, findAddressPoint, dropoffPlan,
} from '../services/dropoffPoint';

describe('geocodeQuery (G: add the city when none was typed)', () => {
  test('adds ", Gqeberha, South Africa" when no city was typed', () => {
    expect(CITY_CONTEXT).toBe(', Gqeberha, South Africa');
    expect(geocodeQuery('  12 Main Road, Walmer  ')).toBe('12 Main Road, Walmer, Gqeberha, South Africa');
  });

  test.each([
    '5 Cape Road, Gqeberha',
    '5 Cape Road, Port Elizabeth',
    '5 Cape Road, port  elizabeth',
    '5 Cape Road, Nelson Mandela Bay',
    '1 Main Street, Kariega',
    '1 Main Street, Uitenhage',
    '1 Main Street, Despatch',
  ])('leaves %p alone (a metro city is already there)', (text) => {
    expect(hasCity(text)).toBe(true);
    expect(geocodeQuery(text)).toBe(text.trim());
  });

  test('a street merely containing a city-like word is not a city', () => {
    expect(hasCity('7 Despatcher Lane')).toBe(false);
  });

  test('empty text gives an empty query', () => {
    expect(geocodeQuery('   ')).toBe('');
    expect(geocodeQuery(null)).toBe('');
  });
});

describe('toPoint / savedAddressPoint', () => {
  test('accepts numbers and numeric strings', () => {
    expect(toPoint(-33.96, 25.6)).toEqual({ latitude: -33.96, longitude: 25.6 });
    expect(toPoint('-33.96', '25.6')).toEqual({ latitude: -33.96, longitude: 25.6 });
  });

  test.each([
    [null, 25.6], [-33.96, null], ['', 25.6], [undefined, 25.6],
    ['abc', 25.6], [NaN, 25.6], [91, 25.6], [-33.96, 181],
  ])('rejects (%p, %p)', (lat, lng) => {
    expect(toPoint(lat, lng)).toBeNull();
  });

  test('0,0 is a number but still a real point (no truthiness check)', () => {
    expect(toPoint(0, 0)).toEqual({ latitude: 0, longitude: 0 });
  });

  test('saved address coordinates, or null', () => {
    expect(savedAddressPoint({ lat: '-33.95', lng: '25.58' })).toEqual({ latitude: -33.95, longitude: 25.58 });
    expect(savedAddressPoint({ lat: null, lng: null })).toBeNull();
    expect(savedAddressPoint(null)).toBeNull();
  });
});

describe('matchSavedAddress (restored draft re-link)', () => {
  const home = { id: 'a1', full_address: '12 Main Road, Walmer', lat: 1, lng: 2 };
  const work = { id: 'a2', street: '5 Cape Road', lat: 3, lng: 4 };

  test('exact text, ignoring outer spaces and case', () => {
    expect(matchSavedAddress('  12 MAIN road, walmer ', [home, work])).toBe(home);
    expect(matchSavedAddress('5 Cape Road', [home, work])).toBe(work);
  });

  test('no partial matches', () => {
    expect(matchSavedAddress('12 Main Road', [home, work])).toBeNull();
  });

  test('two saved addresses with the same text: no guess', () => {
    expect(matchSavedAddress('12 Main Road, Walmer', [home, { ...home, id: 'a3' }])).toBeNull();
  });

  test('empty text or no list', () => {
    expect(matchSavedAddress('', [home])).toBeNull();
    expect(matchSavedAddress('12 Main Road, Walmer', undefined)).toBeNull();
  });

  test('savedAddressText prefers full_address over street', () => {
    expect(savedAddressText({ full_address: 'Full', street: 'Street' })).toBe('Full');
    expect(savedAddressText({ street: 'Street' })).toBe('Street');
    expect(savedAddressText(null)).toBe('');
  });
});

describe('findAddressPoint', () => {
  test('sends the city-qualified query and returns the first result', async () => {
    const geocode = jest.fn().mockResolvedValue([{ latitude: -33.97, longitude: 25.6 }, { latitude: 0, longitude: 0 }]);
    await expect(findAddressPoint('12 Main Road', geocode))
      .resolves.toEqual({ status: 'found', point: { latitude: -33.97, longitude: 25.6 } });
    expect(geocode).toHaveBeenCalledWith('12 Main Road, Gqeberha, South Africa');
  });

  test('no results is not found', async () => {
    await expect(findAddressPoint('nowhere', jest.fn().mockResolvedValue([]))).resolves.toEqual({ status: 'not_found' });
  });

  test('a geocoder error is not found (never a silent GPS fallback)', async () => {
    await expect(findAddressPoint('x', jest.fn().mockRejectedValue(new Error('offline')))).resolves.toEqual({ status: 'not_found' });
  });

  test('a result without real coordinates is not found', async () => {
    await expect(findAddressPoint('x', jest.fn().mockResolvedValue([{ latitude: null, longitude: 25 }]))).resolves.toEqual({ status: 'not_found' });
  });

  test('empty text never calls the geocoder', async () => {
    const geocode = jest.fn();
    await expect(findAddressPoint('  ', geocode)).resolves.toEqual({ status: 'not_found' });
    expect(geocode).not.toHaveBeenCalled();
  });
});

describe('dropoffPlan', () => {
  test('selected saved address with coordinates, field shows its text: used as is', () => {
    expect(dropoffPlan({ selectedAddress: { lat: -33.9, lng: 25.5, full_address: 'Home St' }, typedText: ' home st ' }))
      .toEqual({ kind: 'saved', point: { latitude: -33.9, longitude: 25.5 } });
  });

  test('selected saved address whose text is no longer in the field: the field is looked up, not its coordinates', () => {
    expect(dropoffPlan({ selectedAddress: { lat: -33.9, lng: 25.5, full_address: 'Home St' }, typedText: '9 Park Drive' }))
      .toEqual({ kind: 'lookup', text: '9 Park Drive' });
  });

  test('selected saved address without coordinates: its text is looked up', () => {
    expect(dropoffPlan({ selectedAddress: { lat: null, lng: null, full_address: ' Home St ' }, typedText: 'Home St' }))
      .toEqual({ kind: 'lookup', text: 'Home St' });
  });

  test('typed text: look it up', () => {
    expect(dropoffPlan({ selectedAddress: null, typedText: ' 9 Park Drive ' }))
      .toEqual({ kind: 'lookup', text: '9 Park Drive' });
  });
});
