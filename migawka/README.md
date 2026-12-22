# Migawka

Zdalna migawka. Jedno urządzenie jest aparatem, drugie pilotem z podglądem na żywo. Role zamienia jeden przycisk.

## Uruchomienie na GitHub Pages

1. W repozytorium: Settings → Pages → Source: Deploy from a branch → Branch: `main`, folder `/ (root)` → Save.
2. Po minucie lub dwóch strona działa pod `https://<użytkownik>.github.io/<repozytorium>/migawka/`.

Aparat w przeglądarce wymaga https, więc plik otwarty z dysku nie zadziała.

## Używanie

1. Otwórz stronę na jednym urządzeniu i zeskanuj kod QR aparatem drugiego (albo przepisz kod). Tylko raz.
2. Wybierz, które urządzenie robi zdjęcia.
3. Przy pierwszym użyciu aparatu zezwól na dostęp. Przy drugim zdjęciu Chrome może zapytać o pobieranie wielu plików: też zezwól.

Następnym razem wystarczy otworzyć stronę na obu urządzeniach.

## Co warto wiedzieć

- Migawka robi zdjęcia własnym widokiem aparatu w przeglądarce. Strona internetowa nie może nacisnąć spustu w systemowej aplikacji Aparat.
- Na obu urządzeniach strona musi być otwarta, a ekran włączony (aplikacja sama blokuje wygaszanie).
- Zdjęcia trafiają do folderu Pobrane w aparacie. Zapis także w pilocie włącza się w ustawieniach.
- Pełna rozdzielczość działa w Chrome na Androidzie, jeśli pozwala na to telefon. W innym razie zapisuje się klatka z podglądu.
- Internet jest potrzebny do odnalezienia się urządzeń. Najlepiej, gdy oba są w tej samej sieci Wi-Fi.

## Prywatność

Obraz i zdjęcia idą między urządzeniami szyfrowanym połączeniem WebRTC i nigdzie się nie zapisują. Publiczny serwer PeerJS pomaga urządzeniom się odnaleźć. Gdy sieć nie pozwala na bezpośrednie połączenie, zaszyfrowany strumień może przejść przez serwer pośredniczący PeerJS. Kod parowania zna tylko para urządzeń: kto go ma, może się połączyć, więc nie udostępniaj zrzutu ekranu z kodem.

## Pliki

- `index.html`, `style.css`, `app.js`: aplikacja, bez budowania
- `lib/`: [PeerJS](https://peerjs.com) 1.5.5 i [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) 2.0.4 (MIT)
- `fonts/`: Barlow Semi Condensed (OFL)
