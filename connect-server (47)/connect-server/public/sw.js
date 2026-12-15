// Service worker больше не используется: при первом обновлении он сам снимает регистрацию и не кэширует страницы.
self.addEventListener("install", function () { self.skipWaiting(); });
self.addEventListener("activate", function (e) { e.waitUntil(self.registration.unregister()); });
