// The demo house: five cameras that do not exist. Serials are made up.
const BASE = 'T8010P0000000001';

export const cameras = [
  { name: 'front-door', title: 'Front door', serial: 'T8210P0000000001', model: 'T8210', station: BASE, battery: 87,
    icon: 'mdi:doorbell-video', group: 'Around the house', watched: 12, event: { kinds: ['person'], ago: 3 } },
  { name: 'driveway', title: 'Driveway', serial: 'T8113N0000000002', model: 'T8113', station: BASE, battery: 64,
    icon: 'mdi:car-outline', group: 'Around the house', watched: 95, event: { kinds: ['vehicle'], ago: 47 } },
  { name: 'garden', title: 'Garden', serial: 'T8113N0000000003', model: 'T8113', station: BASE, battery: 22,
    icon: 'mdi:flower-outline', group: 'Around the house', watched: 26 * 60, event: { kinds: ['pet'], ago: 190 } },
  // Indoor cameras are their own station and run on mains power.
  { name: 'garage', title: 'Garage', serial: 'T8410P0000000004', model: 'T8410', station: 'T8410P0000000004',
    icon: 'mdi:garage-variant', group: 'Inside', watched: 210, event: { kinds: [], ago: 340 } },
  { name: 'hallway', title: 'Hallway', serial: 'T8410P0000000005', model: 'T8410', station: 'T8410P0000000005',
    icon: 'mdi:door', group: 'Inside', watched: 31 },
];

export const PORTS = { eufy: 3791, service: 8792, homeAssistant: 8124 };
