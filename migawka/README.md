# Migawka

Zdalna migawka i kamera. Jedno urządzenie robi zdjęcia lub filmy, drugie jest pilotem z podglądem na żywo. Role zamienia jeden przycisk.

## Uruchomienie na GitHub Pages

1. W repozytorium: Settings → Pages → Source: Deploy from a branch → Branch: `main`, folder `/ (root)` → Save.
2. Po minucie lub dwóch strona działa pod `https://<użytkownik>.github.io/<repozytorium>/migawka/`.

Aparat w przeglądarce wymaga https, więc plik otwarty z dysku nie zadziała.

## Używanie

1. Otwórz stronę na jednym urządzeniu i zeskanuj kod QR aparatem drugiego (albo przepisz kod). Tylko raz.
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
- Internet jest potrzebny do odnalezienia się urządzeń. Oba powinny być w tej samej sieci Wi-Fi, bo aplikacja nie ma serwera pośredniczącego.

## Przeglądarka

Najpewniej działa Chrome na obu urządzeniach. Brave może ukrywać adres urządzenia w sieci domowej i wtedy połączenie bezpośrednie się nie udaje. Migawka sprawdza to po otwarciu i pokazuje wskazówkę. W Brave na Androidzie: Ustawienia, Brave Shields & privacy, WebRTC IP handling policy, opcja Default.

## Prywatność

Obraz i zdjęcia idą między urządzeniami szyfrowanym połączeniem WebRTC i nigdzie się nie zapisują. Publiczny serwer PeerJS pomaga urządzeniom się tylko odnaleźć. Kod parowania zna tylko para urządzeń: kto go ma, może się połączyć, więc nie udostępniaj zrzutu ekranu z kodem.

## Pliki

- `index.html`, `style.css`, `app.js`: aplikacja, bez budowania
- `lib/`: [PeerJS](https://peerjs.com) 1.5.5 i [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) 2.0.4 (MIT)
- `fonts/`: Barlow Semi Condensed (OFL)
