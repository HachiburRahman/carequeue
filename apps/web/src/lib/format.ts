const zone = 'Asia/Dhaka';
export const taka = (paisa: number) =>
  `৳${(paisa / 100).toLocaleString('en-BD', { maximumFractionDigits: 2 })}`;
export const time = (iso: string) =>
  new Date(iso).toLocaleTimeString('en-GB', { timeZone: zone, hour: '2-digit', minute: '2-digit' });
export const day = (iso: string) =>
  new Date(iso).toLocaleDateString('en-GB', {
    timeZone: zone,
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  });
export const dateTime = (iso: string) => `${day(iso)}, ${time(iso)}`;
export const label = (value: string) => value.charAt(0) + value.slice(1).toLowerCase().replace(/_/g, ' ');
