/** A dark Google Maps style matching the app tokens (roads readable, POIs muted). */
export const DARK_MAP_STYLE = [
  { elementType: 'geometry', stylers: [{ color: '#14181e' }] },
  { elementType: 'labels.text.fill', stylers: [{ color: '#aeb6c1' }] },
  { elementType: 'labels.text.stroke', stylers: [{ color: '#0a0c0f' }] },
  { featureType: 'poi', stylers: [{ visibility: 'off' }] },
  { featureType: 'road', elementType: 'geometry', stylers: [{ color: '#2a323c' }] },
  { featureType: 'road.highway', elementType: 'geometry', stylers: [{ color: '#3a4450' }] },
  { featureType: 'water', elementType: 'geometry', stylers: [{ color: '#0e2233' }] },
  { featureType: 'transit', stylers: [{ visibility: 'off' }] },
];
