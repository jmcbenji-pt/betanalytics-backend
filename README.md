# BetAnalytics Backend

Backend gratuito para obter xG real (Understat) e notícias (Google News) para a app BetAnalytics Pro.

## Endpoints

- `GET /ping` — testar se está ativo
- `GET /xg?home=Benfica&away=Porto&league=portugal%201` — obter xG estimado
- `GET /news?home=Benfica&away=Porto` — obter notícias relevantes
- `GET /leagues` — listar ligas suportadas
- `POST /cache/clear` — limpar cache

## Deploy no Render.com (gratuito)

1. Criar conta em render.com (login com GitHub)
2. New + → Web Service
3. Ligar este repositório
4. Build command: `npm install`
5. Start command: `npm start`
6. Plan: Free
7. Variável de ambiente opcional: `FOOTBALL_DATA_KEY` (chave gratuita de football-data.org)

Nota: no plano gratuito do Render, o serviço "adormece" após 15 min de inatividade e demora ~30-50s a "acordar" no primeiro pedido.
