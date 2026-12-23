# Migawka

Zdalna migawka i kamera. Jedno urządzenie robi zdjęcia lub filmy, drugie jest pilotem z podglądem na żywo. Role zamienia jeden przycisk.

## Uruchomienie na GitHub Pages

1. W repozytorium: Settings → Pages → Source: Deploy from a branch → Branch: `main`, folder `/ (root)` → Save.
2. Po minucie lub dwóch strona działa pod `https://<użytkownik>.github.io/<repozytorium>/migawka/`.

Aparat w przeglądarce wymaga https, więc plik otwarty z dysku nie zadziała.

## Używanie

1. Otwórz stronę na jednym urządzeniu i zeskanuj kod QR aparatem drugiego (albo przepisz kod), porównaj kod i potwierdź. Tylko raz.
2. Wybierz, które urządzenie robi zdjęcia.
3. Przy pierwszym użyciu aparatu zezwól na dostęp (w trybie Film także do mikrofonu). Przy drugim zdjęciu Chrome może zapytać o pobieranie wielu plików: też zezwól.

Następnym razem wystarczy otworzyć stronę na obu urządzeniach. Na każdym działa jedna karta: ta otwarta ostatnio. Starsze same ustępują.

Gdy urządzenia długo się szukają, na ekranie pojawia się opis stanu (wersja, serwer, odpowiedź drugiej strony).

## Co warto wiedzieć

- Migawka robi zdjęcia własnym widokiem aparatu w przeglądarce. Strona internetowa nie może nacisnąć spustu w systemowej aplikacji Aparat.
- Na obu urządzeniach strona musi być otwarta, a ekran włączony (aplikacja sama blokuje wygaszanie).
- Zdjęcia trafiają do folderu Pobrane w aparacie. Zapis także w pilocie włącza się w ustawieniach.
- Pełna rozdzielczość działa w Chrome na Androidzie, jeśli pozwala na to telefon. W innym razie zapisuje się klatka z podglądu.
- Filmy: 1080p, 30 lub 60 kl./s. Na ekranie widać, ile klatek aparat naprawdę daje. Wiele telefonów udostępnia przeglądarce tylko 30.
- Film zostaje w aparacie. Pilot pokazuje miniaturę i pobiera plik na żądanie albo od razu, jeśli włączysz „Zapisuj też w pilocie”.
- Gdy zwykły podgląd wideo nie ruszy w kilka sekund, włącza się zapasowy, około 9 klatek na sekundę.
- Internet jest potrzebny do odnalezienia się urządzeń. Najszybciej działa w tej samej sieci Wi-Fi, bo urządzenia łączą się wtedy bezpośrednio.
- Gdy połączenie bezpośrednie się nie uda (blokuje je przeglądarka albo router), po kilku sekundach włącza się droga przez internet. Podgląd ma wtedy około 6 do 9 klatek na sekundę, a pełne pliki przesyłają się na pilota po dotknięciu „Pobierz”. Gdy przeszkoda zniknie, Migawka sama wraca do połączenia bezpośredniego.

## Przeglądarka

Najpewniej działa Chrome na obu urządzeniach. Brave może ukrywać adres urządzenia w sieci domowej, a Chrome może wymagać zgody na dostęp do sieci lokalnej. Wtedy działa droga przez internet. W Brave na Androidzie: Ustawienia, Brave Shields & privacy, WebRTC IP handling policy, opcja Default.

## Prywatność

Obraz i pliki idą między urządzeniami szyfrowanym połączeniem WebRTC. Publiczny serwer PeerJS pomaga im się tylko odnaleźć.

Droga zapasowa prowadzi przez publiczne, darmowe serwery MQTT (EMQX, HiveMQ, Mosquitto, shiftr.io). Wszystko, co przez nie przechodzi, jest wcześniej szyfrowane (AES-256-GCM) kluczem wyliczonym z kodu parowania, więc serwer widzi tylko zaszyfrowane dane, ich rozmiar i adresy internetowe urządzeń. Na ekranie widać wtedy napis „Przez internet”.

Kto zna kod parowania, może się połączyć, więc nie udostępniaj zrzutu ekranu z kodem.

Link z kodem nie łączy sam: Migawka pokazuje kod i czeka na potwierdzenie. Potwierdź tylko wtedy, gdy ten sam kod widać na Twoim drugim urządzeniu.

## Pliki

- `index.html`, `style.css`, `app.js`: aplikacja, bez budowania
- `relay.js`: droga zapasowa przez internet (mały klient MQTT)
- `lib/`: [PeerJS](https://peerjs.com) 1.5.5 i [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) 2.0.4 (MIT)
- `fonts/`: Barlow Semi Condensed (OFL)
