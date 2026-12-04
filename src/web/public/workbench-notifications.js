self.addEventListener('notificationclick', event => {
  event.notification.close();
  const url = new URL(event.notification.data, self.location.origin);
  if (url.origin !== self.location.origin || url.pathname !== '/') return;
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const window = windows.find(client => new URL(client.url).pathname === '/');
    if (!window) return self.clients.openWindow(url.href);
    const target = await window.navigate(url.href);
    return target?.focus();
  })());
});
