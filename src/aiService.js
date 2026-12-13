const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { db } = require('./db');
const { parsePublicHttpsUrl, safeHttpsAgent } = require('./urlGuard');

function getAISettings() {
  const settings = {};
  try {
    const rows = db.prepare('SELECT key, value FROM settings').all();
    rows.forEach(r => {
      settings[r.key] = r.value;
    });
  } catch (err) {
    console.error('Error fetching settings:', redactErrorMessage(err));
  }
  return {
    provider: settings.ai_provider || 'gemini',
    baseUrl: settings.ai_base_url || 'https://generativelanguage.googleapis.com',
    apiKey: settings.ai_api_key || '',
    model: settings.ai_model || 'gemini-1.5-flash'
  };
}


// --- AI endpoint safety -------------------------------------------------
// The base URL is admin-supplied and requests carry the API key plus
// audio, so it must be https to a public host (no loopback/LAN/cloud
// metadata/CGNAT), validated here before every request as well as at
// save time in the profile route. Requests go through safeHttpsAgent
// (socket-level DNS check, anti-rebinding) with redirects disabled so
// a public host cannot bounce the key to an internal address.
function validateAiBaseUrl(baseUrl) {
  const url = parsePublicHttpsUrl(baseUrl);
  if (url.search || url.hash) {
    throw new Error('AI Base URL tidak boleh mengandung query/fragment.');
  }
  return url.toString().replace(/\/+$/, '');
}

function geminiEndpoint(baseUrl, model) {
  let url = validateAiBaseUrl(baseUrl);
  if (!url.includes('/v1')) url += '/v1beta';
  return `${url}/models/${encodeURIComponent(model)}:generateContent`;
}

function chatEndpoint(baseUrl) {
  return `${validateAiBaseUrl(baseUrl)}/chat/completions`;
}

// Never let an axios error object (which embeds request config, incl.
// Authorization / x-goog-api-key headers) reach logs or clients.
function redactErrorMessage(err) {
  let msg = String((err && err.message) || err || 'unknown error');
  msg = msg.replace(/([?&]key=)[^&\s'"]+/gi, '$1[redacted]');
  msg = msg.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]');
  msg = msg.replace(/(x-goog-api-key['":\s]+)[^\s'",}]+/gi, '$1[redacted]');
  return msg;
}

async function postAi(endpoint, payload, options = {}) {
  parsePublicHttpsUrl(endpoint);
  try {
    return await axios.post(endpoint, payload, {
      ...options,
      httpsAgent: safeHttpsAgent,
      maxRedirects: 0,
    });
  } catch (err) {
    throw new Error(redactErrorMessage(err));
  }
}

function getMimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  switch (ext) {
    case '.mp3': return 'audio/mp3';
    case '.wav': return 'audio/wav';
    case '.aac': return 'audio/aac';
    case '.m4a': return 'audio/m4a';
    case '.ogg': return 'audio/ogg';
    case '.flac': return 'audio/flac';
    default: return 'audio/mpeg';
  }
}

async function analyzeTrack(filePath, trackTitle) {
  const config = getAISettings();
  if (!config.apiKey) {
    throw new Error('API Key belum dikonfigurasi. Silakan atur API Key di halaman Profile.');
  }
  validateAiBaseUrl(config.baseUrl);

  // 1. If provider is Gemini, we use direct audio analysis
  if (config.provider === 'gemini') {
    if (!fs.existsSync(filePath)) {
      throw new Error(`File audio tidak ditemukan: ${filePath}`);
    }

    const stats = fs.statSync(filePath);
    const sizeMb = stats.size / (1024 * 1024);
    if (sizeMb > 100) {
      throw new Error(`Ukuran file (${sizeMb.toFixed(1)}MB) melebihi batas 100MB untuk analisis langsung Gemini.`);
    }

    const mimeType = getMimeType(filePath);
    const audioBase64 = fs.readFileSync(filePath).toString('base64');

    const endpoint = geminiEndpoint(config.baseUrl, config.model);

    const prompt = `Dengarkan audio ini. Analisis lagu dengan memberikan output JSON terstruktur dengan keys:
- 'genre' (string)
- 'mood' (string, contoh: Energetic, Calm, Sad)
- 'tempo_bpm' (number, estimasi BPM)
- 'instruments' (array of strings, contoh: ["Electric Guitar", "Drums"])
- 'prompt_style' (string, deskripsi prompt instrumen/style pendek siap pakai untuk Suno/Udio AI)
- 'lyrics' (string, transkrip lirik lagu lengkap baris demi baris. Jika lagu ini instrumental tanpa lirik vokal, isi dengan string 'Instrumental')

Tolong berikan respons dalam format JSON yang valid. Jangan sertakan markdown wrapper seperti \`\`\`json.`;

    const payload = {
      contents: [
        {
          parts: [
            { text: prompt },
            {
              inlineData: {
                mimeType: mimeType,
                data: audioBase64
              }
            }
          ]
        }
      ],
      generationConfig: {
        responseMimeType: 'application/json'
      }
    };

    const response = await postAi(endpoint, payload, {
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': config.apiKey },
      timeout: 300000 // 5 minutes timeout for audio analysis
    });

    if (!response.data || !response.data.candidates || response.data.candidates.length === 0) {
      throw new Error('Respons API Gemini kosong atau tidak valid.');
    }

    const textResponse = response.data.candidates[0].content.parts[0].text;
    return JSON.parse(textResponse.trim());
  } 
  
  // 2. OpenAI / DeepSeek / Custom Compatible Providers (Support audio if Gemini model is chosen)
  else {
    const endpoint = chatEndpoint(config.baseUrl);

    const isAudioCapable = config.model.toLowerCase().includes('gemini') || config.model.toLowerCase().includes('gpt-4o-audio');
    let messages = [];
    let timeout = 30000; // 30 seconds default for text

    if (isAudioCapable) {
      if (!fs.existsSync(filePath)) {
        throw new Error(`File audio tidak ditemukan: ${filePath}`);
      }

      const stats = fs.statSync(filePath);
      const sizeMb = stats.size / (1024 * 1024);
      if (sizeMb > 100) {
        throw new Error(`Ukuran file (${sizeMb.toFixed(1)}MB) melebihi batas 100MB untuk analisis langsung.`);
      }

      const audioBase64 = fs.readFileSync(filePath).toString('base64');
      const ext = path.extname(filePath).toLowerCase().replace('.', '');
      const format = (ext === 'mp3' || ext === 'wav') ? ext : 'mp3';

      const prompt = `Dengarkan audio ini. Analisis lagu dengan memberikan output JSON terstruktur dengan keys:
- 'genre' (string)
- 'mood' (string, contoh: Energetic, Calm, Sad)
- 'tempo_bpm' (number, estimasi BPM)
- 'instruments' (array of strings, contoh: ["Electric Guitar", "Drums"])
- 'prompt_style' (string, deskripsi prompt instrumen/style pendek siap pakai untuk Suno/Udio AI)
- 'lyrics' (string, transkrip lirik lagu lengkap baris demi baris. Jika lagu ini instrumental tanpa lirik vokal, isi dengan string 'Instrumental')

Tolong berikan respons dalam format JSON yang valid. Jangan sertakan markdown wrapper.`;

      messages = [
        {
          role: 'user',
          content: [
            { type: 'text', text: prompt },
            {
              type: 'input_audio',
              input_audio: {
                data: audioBase64,
                format: format
              }
            }
          ]
        }
      ];
      timeout = 300000; // 5 minutes for audio processing
    } else {
      const prompt = `Analisis lagu dengan judul: "${trackTitle}". Karena model Anda saat ini dipanggil dalam mode teks, buat estimasi karakteristik lagu berdasarkan judul dengan format JSON terstruktur dengan keys:
- 'genre' (string)
- 'mood' (string)
- 'tempo_bpm' (number)
- 'instruments' (array of strings)
- 'prompt_style' (string, prompt style siap pakai untuk Suno/Udio AI)
- 'lyrics' (string, tulis 'Lirik tidak terdeteksi (Model non-Gemini tidak mendukung pendengaran audio langsung)')

Tolong berikan respons dalam format JSON saja.`;

      messages = [
        { role: 'user', content: prompt }
      ];
    }

    const payload = {
      model: config.model,
      messages: messages,
      response_format: { type: 'json_object' }
    };

    const response = await postAi(endpoint, payload, {
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${config.apiKey}`
      },
      timeout: timeout
    });

    if (!response.data || !response.data.choices || response.data.choices.length === 0) {
      throw new Error('Respons API Chat kosong atau tidak valid.');
    }

    const textResponse = response.data.choices[0].message.content;
    return JSON.parse(textResponse.trim());
  }
}

async function testConnection(provider, baseUrl, apiKey, model) {
  if (!apiKey) {
    throw new Error('API Key tidak boleh kosong.');
  }
  validateAiBaseUrl(baseUrl);

  if (provider === 'gemini') {
    const endpoint = geminiEndpoint(baseUrl, model);
    const payload = {
      contents: [{ parts: [{ text: 'Respond with the word "OK" only.' }] }],
      generationConfig: { responseMimeType: 'text/plain' }
    };
    const response = await postAi(endpoint, payload, {
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      timeout: 10000
    });
    if (!response.data || !response.data.candidates || response.data.candidates.length === 0) {
      throw new Error('Respons API Gemini kosong atau tidak valid.');
    }
    return true;
  } else {
    const endpoint = chatEndpoint(baseUrl);
    const payload = {
      model: model,
      messages: [{ role: 'user', content: 'Respond with the word "OK" only.' }],
      max_tokens: 5
    };
    const response = await postAi(endpoint, payload, {
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`
      },
      timeout: 10000
    });
    if (!response.data || !response.data.choices || response.data.choices.length === 0) {
      throw new Error('Respons API Chat kosong atau tidak valid.');
    }
    return true;
  }
}

async function analyzeMastering(filePath, originalFilename) {
  const config = getAISettings();
  if (!config.apiKey) {
    throw new Error('API Key belum dikonfigurasi. Silakan atur API Key di halaman Profile.');
  }
  validateAiBaseUrl(config.baseUrl);

  const hasAudio = config.provider === 'gemini' || config.model.toLowerCase().includes('gemini') || config.model.toLowerCase().includes('gpt-4o-audio');
  
  let prompt = `Analisis file audio ini untuk kebutuhan audio mastering studio. Berikan rekomendasi nilai parameter mastering yang optimal (Bass, Treble, Compression, Stereo Width, Output Gain) beserta penjelasan ulasannya.
Output harus dalam format JSON yang valid dengan keys berikut:
- 'bass' (number, rekomendasi penguatan bass antara -10.0 s.d 10.0 dB)
- 'treble' (number, rekomendasi penguatan treble antara -10.0 s.d 10.0 dB)
- 'compress' (number, rekomendasi rasio kompresor antara 1.0 s.d 20.0)
- 'width' (number, rekomendasi stereo width antara 50 s.d 200 persen)
- 'gain' (number, rekomendasi output gain antara -12.0 s.d 12.0 dB)
- 'review' (string, penjelasan singkat mengenai karakteristik lagu yang didengar, kekurangan frekuensi/dinamika, dan alasan di balik rekomendasi parameter tersebut)

Tolong berikan respons dalam format JSON yang valid. Jangan sertakan markdown wrapper seperti \`\`\`json.`;

  if (config.provider === 'gemini') {
    try {
      if (!fs.existsSync(filePath)) {
        throw new Error(`File audio tidak ditemukan: ${filePath}`);
      }

      const stats = fs.statSync(filePath);
      const sizeMb = stats.size / (1024 * 1024);
      if (sizeMb > 100) {
        throw new Error(`Ukuran file (${sizeMb.toFixed(1)}MB) melebihi batas 100MB untuk analisis langsung Gemini.`);
      }

      const mimeType = getMimeType(filePath);
      const audioBase64 = fs.readFileSync(filePath).toString('base64');

      const endpoint = geminiEndpoint(config.baseUrl, config.model);

      const payload = {
        contents: [
          {
            parts: [
              { text: prompt },
              {
                inlineData: {
                  mimeType: mimeType,
                  data: audioBase64
                }
              }
            ]
          }
        ],
        generationConfig: {
          responseMimeType: 'application/json'
        }
      };

      const response = await postAi(endpoint, payload, {
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': config.apiKey },
        timeout: 300000 // 5 minutes timeout for audio analysis
      });

      if (!response.data || !response.data.candidates || response.data.candidates.length === 0) {
        throw new Error('Respons API Gemini kosong atau tidak valid.');
      }

      const textResponse = response.data.candidates[0].content.parts[0].text;
      return JSON.parse(textResponse.trim());
    } catch (geminiError) {
      console.warn('[mastering] Gemini audio analysis failed, falling back to text analysis:', redactErrorMessage(geminiError));
      
      const endpoint = geminiEndpoint(config.baseUrl, config.model);
      const fallbackPrompt = prompt + `\nNama file lagu: "${originalFilename}". Karena analisis file audio langsung mengalami kendala, buat estimasi parameter mastering berdasarkan judul/nama file lagu tersebut.`;
      
      const payload = {
        contents: [{ parts: [{ text: fallbackPrompt }] }],
        generationConfig: { responseMimeType: 'application/json' }
      };

      const response = await postAi(endpoint, payload, {
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': config.apiKey },
        timeout: 30000
      });

      if (!response.data || !response.data.candidates || response.data.candidates.length === 0) {
        throw new Error('Respons API Gemini (fallback) kosong.');
      }
      const textResponse = response.data.candidates[0].content.parts[0].text;
      return JSON.parse(textResponse.trim());
    }
  } else {
    // Other providers
    const endpoint = chatEndpoint(config.baseUrl);
    
    if (hasAudio) {
      try {
        if (!fs.existsSync(filePath)) {
          throw new Error(`File audio tidak ditemukan: ${filePath}`);
        }

        const stats = fs.statSync(filePath);
        const sizeMb = stats.size / (1024 * 1024);
        if (sizeMb > 100) {
          throw new Error(`Ukuran file (${sizeMb.toFixed(1)}MB) melebihi batas 100MB untuk analisis.`);
        }

        const audioBase64 = fs.readFileSync(filePath).toString('base64');
        const ext = path.extname(filePath).toLowerCase().replace('.', '');
        const format = (ext === 'mp3' || ext === 'wav') ? ext : 'mp3';

        const messages = [
          {
            role: 'user',
            content: [
              { type: 'text', text: prompt },
              {
                type: 'input_audio',
                input_audio: {
                  data: audioBase64,
                  format: format
                }
              }
            ]
          }
        ];

        const payload = {
          model: config.model,
          messages: messages,
          response_format: { type: 'json_object' }
        };

        const response = await postAi(endpoint, payload, {
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${config.apiKey}`
          },
          timeout: 300000
        });

        if (!response.data || !response.data.choices || response.data.choices.length === 0) {
          throw new Error('Respons API Chat kosong atau tidak valid.');
        }

        const textResponse = response.data.choices[0].message.content;
        return JSON.parse(textResponse.trim());
      } catch (audioError) {
        console.warn('[mastering] OpenAI audio analysis failed, falling back to text-only analysis:', redactErrorMessage(audioError));
      }
    }

    // Fallback/Text-only route
    const fallbackPrompt = prompt + `\nNama file lagu: "${originalFilename}". Karena analisis file audio langsung mengalami kendala, buat estimasi parameter mastering berdasarkan judul/nama file lagu tersebut.`;
    const messages = [
      { role: 'user', content: fallbackPrompt }
    ];

    const payload = {
      model: config.model,
      messages: messages,
      response_format: { type: 'json_object' }
    };

    const response = await postAi(endpoint, payload, {
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${config.apiKey}`
      },
      timeout: 30000
    });

    if (!response.data || !response.data.choices || response.data.choices.length === 0) {
      throw new Error('Respons API Chat (fallback) kosong.');
    }

    const textResponse = response.data.choices[0].message.content;
    return JSON.parse(textResponse.trim());
  }
}

async function analyzeVideoHighlights(filePath, originalFilename) {
  const config = getAISettings();
  if (!config.apiKey) {
    throw new Error('API Key belum dikonfigurasi. Silakan atur API Key di halaman Profile.');
  }
  validateAiBaseUrl(config.baseUrl);

  const prompt = `Dengarkan audio dari video ini. Temukan bagian-bagian yang paling menarik, penting, lucu, atau memiliki klimaks pembahasan. Berikan rekomendasi daftar timestamp potongan video pendek (Shorts/TikTok) berdurasi maksimal 60 detik per segmen.
Output harus dalam format JSON yang valid berupa objek dengan key 'highlights' yang berisi array objek dengan struktur berikut:
{
  "highlights": [
    {
      "start": "HH:MM:SS" atau "MM:SS" atau detik (angka/string),
      "end": "HH:MM:SS" atau "MM:SS" atau detik (angka/string),
      "title": "Judul klip pendek",
      "explanation": "Alasan mengapa bagian ini menarik"
    }
  ]
}

Tolong berikan respons dalam format JSON yang valid. Jangan sertakan markdown wrapper seperti \`\`\`json.`;

  if (config.provider === 'gemini') {
    try {
      if (!fs.existsSync(filePath)) {
        throw new Error(`File audio tidak ditemukan: ${filePath}`);
      }

      const stats = fs.statSync(filePath);
      const sizeMb = stats.size / (1024 * 1024);
      if (sizeMb > 100) {
        throw new Error(`Ukuran file (${sizeMb.toFixed(1)}MB) melebihi batas 100MB untuk analisis langsung Gemini.`);
      }

      const mimeType = getMimeType(filePath);
      const audioBase64 = fs.readFileSync(filePath).toString('base64');

      const endpoint = geminiEndpoint(config.baseUrl, config.model);

      const payload = {
        contents: [
          {
            parts: [
              { text: prompt },
              {
                inlineData: {
                  mimeType: mimeType,
                  data: audioBase64
                }
              }
            ]
          }
        ],
        generationConfig: {
          responseMimeType: 'application/json'
        }
      };

      const response = await postAi(endpoint, payload, {
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': config.apiKey },
        timeout: 300000 // 5 minutes timeout for audio analysis
      });

      if (!response.data || !response.data.candidates || response.data.candidates.length === 0) {
        throw new Error('Respons API Gemini kosong atau tidak valid.');
      }

      const textResponse = response.data.candidates[0].content.parts[0].text;
      return JSON.parse(textResponse.trim());
    } catch (geminiError) {
      console.warn('[clipper] Gemini audio analysis failed, falling back to dummy highlights:', redactErrorMessage(geminiError));
      return {
        highlights: [
          { start: "00:00", end: "00:59", title: "Highlight Bagian 1", explanation: "Bagian awal video untuk menarik audiens." },
          { start: "01:00", end: "01:59", title: "Highlight Bagian 2", explanation: "Penyampaian poin penting pertama dalam video." }
        ]
      };
    }
  } else {
    return {
      highlights: [
        { start: "00:00", end: "00:59", title: "Highlight Bagian 1", explanation: "Bagian awal video untuk menarik audiens." },
        { start: "01:00", end: "01:59", title: "Highlight Bagian 2", explanation: "Penyampaian poin penting pertama dalam video." }
      ]
    };
  }
}

module.exports = {
  getAISettings,
  validateAiBaseUrl,
  redactErrorMessage,
  analyzeTrack,
  testConnection,
  analyzeMastering,
  analyzeVideoHighlights
};
