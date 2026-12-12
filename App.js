import React, { useState, useRef, useEffect, useMemo, useCallback } from 'react';
import {
  StyleSheet,
  Text,
  View,
  TouchableOpacity,
  TextInput,
  SafeAreaView,
  Alert,
  ActivityIndicator,
  ScrollView,
  Platform,
} from 'react-native';
import { StatusBar } from 'expo-status-bar';
import * as DocumentPicker from 'expo-document-picker';
import { File, Paths } from 'expo-file-system';
import { createAudioPlayer, setAudioModeAsync } from 'expo-audio';
import * as SecureStore from 'expo-secure-store';
import * as Speech from 'expo-speech';
import { WebView } from 'react-native-webview';
import { extractTextFromPdfBytes } from './utils/pdfTextExtractor';

const regionNames =
  typeof Intl !== 'undefined' && Intl.DisplayNames
    ? new Intl.DisplayNames(['en'], { type: 'region' })
    : null;

const languageNames =
  typeof Intl !== 'undefined' && Intl.DisplayNames
    ? new Intl.DisplayNames(['en'], { type: 'language' })
    : null;

function formatLangLabel(langCode) {
  if (!langCode) return 'Unknown';
  const normalized = langCode.replace('_', '-');
  if (normalized.toLowerCase().startsWith('az')) {
    return `Azerbaijani · ${normalized}`;
  }
  const [baseLang, region] = normalized.split('-');

  let langLabel = baseLang.toUpperCase();
  try {
    if (languageNames && baseLang) {
      langLabel = languageNames.of(baseLang) || langLabel;
    }
  } catch {
    // Fallback to raw code
  }

  let regionLabel = '';
  try {
    if (regionNames && region) {
      regionLabel = regionNames.of(region.toUpperCase()) || region.toUpperCase();
    }
  } catch {
    // Fallback to raw region
  }

  return regionLabel
    ? `${langLabel} (${regionLabel}) · ${normalized}`
    : `${langLabel} · ${normalized}`;
}

function formatFileSize(bytes) {
  if (typeof bytes !== 'number' || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function pickBestVoiceForLang(voices, langCode) {
  const matching = voices.filter((v) => v.lang === langCode);
  if (!matching.length) return null;

  if (langCode.toLowerCase().startsWith('az')) {
    return (
      matching.find((v) => v.name.toLowerCase().includes('babek')) ||
      matching.find((v) => !v.name.toLowerCase().includes('banu')) ||
      matching[0]
    );
  }

  if (langCode.toLowerCase().startsWith('tr')) {
    return (
      matching.find(
        (v) =>
          v.name.toLowerCase().includes('ahmet') ||
          v.name.toLowerCase().includes('cem')
      ) || matching[0]
    );
  }

  return matching[0];
}

function pickDefaultVoice(voices) {
  if (!voices.length) return null;
  const babek = voices.find(
    (v) =>
      v.lang.toLowerCase().startsWith('az') &&
      v.name.toLowerCase().includes('babek')
  );
  const anyAz = voices.find((v) => v.lang.toLowerCase().startsWith('az'));
  const anyTr = voices.find((v) => v.lang.toLowerCase().startsWith('tr'));
  const anyEn = voices.find((v) => v.lang.toLowerCase().startsWith('en'));
  return babek || anyAz || anyTr || anyEn || voices[0];
}

const ELEVENLABS_API_KEY_STORAGE = 'elevenlabs-api-key';

function getElevenLabsErrorMessage(body, status, action) {
  const detail = body.detail?.message || body.detail || body.message;
  if (typeof detail === 'string') return detail;
  if (typeof detail?.message === 'string') return detail.message;
  return `${action} failed (${status}).`;
}

async function fetchElevenLabsAzerbaijaniVoices(apiKey) {
  const response = await fetch(
    'https://api.elevenlabs.io/v2/voices?language=az&page_size=100&include_total_count=false',
    { headers: { 'xi-api-key': apiKey } }
  );
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(
      getElevenLabsErrorMessage(body, response.status, 'ElevenLabs voice lookup')
    );
  }
  const body = await response.json();
  return (body.voices || []).map((voice) => ({
    id: voice.voice_id,
    name: voice.name,
    lang: 'az',
  }));
}

async function fetchNormalizedVoices() {
  if (Platform.OS === 'web') {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
      return [];
    }
    const voices = window.speechSynthesis.getVoices();
    return voices.map((v, idx) => ({
      id: v.voiceURI || `${v.name}-${v.lang}-${idx}`,
      name: v.name,
      lang: v.lang,
    }));
  }

  const voices = await Speech.getAvailableVoicesAsync();
  return voices.map((v, idx) => ({
    id: v.identifier || `${v.name}-${v.language}-${idx}`,
    name: v.name,
    lang: v.language,
  }));
}

/**
 * Splits long text into natural paragraph/sentence chunks safe for AVSpeechSynthesizer
 * and Speech.maxSpeechInputLength, enabling fast startup and chunk progress tracking.
 */
function splitTextForSpeech(text, maxChunkLength) {
  const limit = Math.max(200, maxChunkLength || 1200);
  const paragraphs = text
    .split(/\n+/)
    .map((p) => p.trim())
    .filter(Boolean);

  const chunks = [];
  let buffer = '';

  const flushBuffer = () => {
    const trimmed = buffer.trim();
    if (trimmed) chunks.push(trimmed);
    buffer = '';
  };

  const pushSentence = (sentence) => {
    if (sentence.length <= limit) {
      if (!buffer) {
        buffer = sentence;
      } else if (buffer.length + 1 + sentence.length <= limit) {
        buffer += ' ' + sentence;
      } else {
        flushBuffer();
        buffer = sentence;
      }
      return;
    }

    // Long sentence without punctuation: split on word boundaries
    flushBuffer();
    const words = sentence.split(/\s+/);
    let wordBuf = '';
    for (const word of words) {
      if (word.length > limit) {
        if (wordBuf) {
          chunks.push(wordBuf);
          wordBuf = '';
        }
        for (let i = 0; i < word.length; i += limit) {
          chunks.push(word.slice(i, i + limit));
        }
      } else if (!wordBuf) {
        wordBuf = word;
      } else if (wordBuf.length + 1 + word.length <= limit) {
        wordBuf += ' ' + word;
      } else {
        chunks.push(wordBuf);
        wordBuf = word;
      }
    }
    if (wordBuf) chunks.push(wordBuf);
  };

  for (const para of paragraphs) {
    const sentences = para.match(/[^.!?]+[.!?]*\s*/g) || [para];
    for (const rawSentence of sentences) {
      const sentence = rawSentence.trim();
      if (sentence) pushSentence(sentence);
    }
    flushBuffer();
  }

  return chunks;
}

export default function App() {
  const [fileName, setFileName] = useState('No PDF selected');
  const [fileSizeLabel, setFileSizeLabel] = useState('');
  const [pdfUri, setPdfUri] = useState(null);
  const [extractedText, setExtractedText] = useState('');
  const [pdfMeta, setPdfMeta] = useState({
    pageCount: 0,
    extractedPageCount: 0,
    warning: null,
  });
  const [isExtracting, setIsExtracting] = useState(false);
  const [webViewError, setWebViewError] = useState(null);

  const [activeTab, setActiveTab] = useState('pdf'); // 'pdf' | 'text'
  const [isExpandedPreview, setIsExpandedPreview] = useState(false);

  const [speechStatus, setSpeechStatus] = useState('idle'); // 'idle' | 'speaking' | 'paused'
  const [speechProgress, setSpeechProgress] = useState({ current: 0, total: 0 });
  const [speed, setSpeed] = useState(1.0);

  const [allVoices, setAllVoices] = useState([]);
  const [elevenLabsVoices, setElevenLabsVoices] = useState([]);
  const [elevenLabsKeyInput, setElevenLabsKeyInput] = useState('');
  const [hasElevenLabsKey, setHasElevenLabsKey] = useState(false);
  const [isLoadingElevenLabs, setIsLoadingElevenLabs] = useState(false);
  const [selectedLang, setSelectedLang] = useState('');
  const [selectedVoiceId, setSelectedVoiceId] = useState('');
  const [openMenu, setOpenMenu] = useState(null); // 'lang' | 'voice' | null

  const speechSessionRef = useRef(0);
  const selectedLangRef = useRef('');
  const elevenLabsPlayerRef = useRef(null);
  const elevenLabsPlaybackFinishRef = useRef(null);
  const elevenLabsRequestRef = useRef(null);

  useEffect(() => {
    selectedLangRef.current = selectedLang;
  }, [selectedLang]);

  const applyLoadedVoices = useCallback((voices) => {
    if (!voices.length) return;
    setAllVoices(voices);
    const currentLang = selectedLangRef.current;
    if (currentLang && voices.some((v) => v.lang === currentLang)) {
      return;
    }
    const defaultVoice = pickDefaultVoice(voices);
    if (defaultVoice) {
      selectedLangRef.current = defaultVoice.lang;
      setSelectedLang(defaultVoice.lang);
      setSelectedVoiceId(defaultVoice.id);
    }
  }, []);

  const refreshVoices = useCallback(async () => {
    try {
      const voices = await fetchNormalizedVoices();
      applyLoadedVoices(voices);
    } catch {
      // Ignore transient voice loading errors
    }
  }, [applyLoadedVoices]);

  const loadElevenLabsVoices = useCallback(async (apiKey) => {
    setIsLoadingElevenLabs(true);
    try {
      const voices = await fetchElevenLabsAzerbaijaniVoices(apiKey);
      if (!voices.length) {
        throw new Error(
          'No Azerbaijani voices are available for this ElevenLabs account.'
        );
      }
      setElevenLabsVoices(voices);
      setSelectedVoiceId((current) =>
        voices.some((voice) => voice.id === current) ? current : voices[0].id
      );
      return voices;
    } finally {
      setIsLoadingElevenLabs(false);
    }
  }, []);

  const saveElevenLabsKey = async () => {
    const apiKey = elevenLabsKeyInput.trim();
    if (!apiKey) {
      Alert.alert('API key needed', 'Paste your ElevenLabs API key first.');
      return;
    }
    setIsLoadingElevenLabs(true);
    try {
      const voices = await fetchElevenLabsAzerbaijaniVoices(apiKey);
      if (!voices.length) {
        throw new Error(
          'This account has no Azerbaijani voices available. Check your ElevenLabs account.'
        );
      }
      await SecureStore.setItemAsync(ELEVENLABS_API_KEY_STORAGE, apiKey);
      setHasElevenLabsKey(true);
      setElevenLabsVoices(voices);
      setSelectedLang('az-AZ');
      selectedLangRef.current = 'az-AZ';
      setSelectedVoiceId(voices[0].id);
      setElevenLabsKeyInput('');
      setOpenMenu(null);
    } catch (err) {
      Alert.alert('ElevenLabs setup failed', err?.message || 'Check the API key and try again.');
    } finally {
      setIsLoadingElevenLabs(false);
    }
  };

  const refreshElevenLabsVoices = async () => {
    try {
      const apiKey = await SecureStore.getItemAsync(ELEVENLABS_API_KEY_STORAGE);
      if (!apiKey) {
        setHasElevenLabsKey(false);
        return;
      }
      await loadElevenLabsVoices(apiKey);
    } catch (err) {
      Alert.alert('ElevenLabs error', err?.message || 'Could not load Azerbaijani voices.');
    }
  };

  const removeElevenLabsKey = async () => {
    try {
      await SecureStore.deleteItemAsync(ELEVENLABS_API_KEY_STORAGE);
      setHasElevenLabsKey(false);
      setElevenLabsVoices([]);
      setSelectedVoiceId('');
    } catch (err) {
      Alert.alert('Unable to remove key', err?.message || 'Try again.');
    }
  };

  useEffect(() => {
    if (Platform.OS === 'web') return;
    let active = true;
    SecureStore.getItemAsync(ELEVENLABS_API_KEY_STORAGE)
      .then((apiKey) => {
        if (!active || !apiKey) return;
        setHasElevenLabsKey(true);
        return fetchElevenLabsAzerbaijaniVoices(apiKey).then((voices) => {
          if (!active) return;
          setElevenLabsVoices(voices);
          if (voices.length) {
            setSelectedVoiceId((current) =>
              voices.some((voice) => voice.id === current) ? current : voices[0].id
            );
          }
        });
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    let active = true;

    fetchNormalizedVoices()
      .then((voices) => {
        if (active) applyLoadedVoices(voices);
      })
      .catch(() => {});

    if (
      Platform.OS === 'web' &&
      typeof window !== 'undefined' &&
      'speechSynthesis' in window
    ) {
      const handleVoicesChanged = () => {
        fetchNormalizedVoices()
          .then((voices) => {
            if (active) applyLoadedVoices(voices);
          })
          .catch(() => {});
      };
      window.speechSynthesis.onvoiceschanged = handleVoicesChanged;
      const timer = setTimeout(handleVoicesChanged, 1000);
      return () => {
        active = false;
        clearTimeout(timer);
        if (window.speechSynthesis.onvoiceschanged === handleVoicesChanged) {
          window.speechSynthesis.onvoiceschanged = null;
        }
      };
    }

    return () => {
      active = false;
    };
  }, [applyLoadedVoices]);

  useEffect(() => {
    return () => {
      speechSessionRef.current += 1;
      elevenLabsRequestRef.current?.abort();
      elevenLabsPlaybackFinishRef.current?.('stopped');
      if (
        Platform.OS === 'web' &&
        typeof window !== 'undefined' &&
        'speechSynthesis' in window
      ) {
        window.speechSynthesis.cancel();
      } else {
        Speech.stop().catch(() => {});
      }
    };
  }, []);

  const languages = useMemo(() => {
    const uniqueLangs = Array.from(
      new Set(allVoices.map((v) => v.lang).filter(Boolean))
    );
    if (
      Platform.OS !== 'web' &&
      !uniqueLangs.some((lang) => lang.toLowerCase().startsWith('az'))
    ) {
      uniqueLangs.push('az-AZ');
    }
    return uniqueLangs.sort((a, b) => {
      const aIsAz = a.toLowerCase().startsWith('az') ? -1 : 0;
      const bIsAz = b.toLowerCase().startsWith('az') ? -1 : 0;
      if (aIsAz !== bIsAz) return aIsAz - bIsAz;

      const aIsEn = a.toLowerCase().startsWith('en') ? -1 : 0;
      const bIsEn = b.toLowerCase().startsWith('en') ? -1 : 0;
      if (aIsEn !== bIsEn) return aIsEn - bIsEn;

      return formatLangLabel(a).localeCompare(formatLangLabel(b));
    });
  }, [allVoices]);

  const voicesForSelectedLang = useMemo(() => {
    if (selectedLang.toLowerCase().startsWith('az')) {
      if (Platform.OS === 'web') {
        return allVoices.filter((v) => v.lang.toLowerCase().startsWith('az'));
      }
      return elevenLabsVoices;
    }
    return allVoices.filter((v) => v.lang === selectedLang);
  }, [allVoices, elevenLabsVoices, selectedLang]);

  const activeVoiceObj = useMemo(() => {
    if (selectedLang.toLowerCase().startsWith('az')) {
      if (Platform.OS === 'web') {
        return allVoices.find((v) => v.id === selectedVoiceId) || null;
      }
      return (
        elevenLabsVoices.find((v) => v.id === selectedVoiceId) ||
        elevenLabsVoices[0] ||
        null
      );
    }
    return (
      allVoices.find((v) => v.id === selectedVoiceId) ||
      voicesForSelectedLang[0] ||
      null
    );
  }, [allVoices, elevenLabsVoices, selectedLang, selectedVoiceId, voicesForSelectedLang]);

  const readAccessUri = useMemo(() => {
    if (!pdfUri) return undefined;
    const slashIdx = pdfUri.lastIndexOf('/');
    return slashIdx > 0 ? pdfUri.slice(0, slashIdx + 1) : pdfUri;
  }, [pdfUri]);

  const stopSpeech = useCallback(async () => {
    speechSessionRef.current += 1;
    setSpeechStatus('idle');
    setSpeechProgress({ current: 0, total: 0 });
    elevenLabsRequestRef.current?.abort();
    elevenLabsPlaybackFinishRef.current?.('stopped');
    try {
      if (
        Platform.OS === 'web' &&
        typeof window !== 'undefined' &&
        'speechSynthesis' in window
      ) {
        window.speechSynthesis.cancel();
      } else {
        await Speech.stop();
      }
    } catch {
      // Ignore stop errors
    }
  }, []);

  const handleSelectLanguage = (langCode) => {
    setSelectedLang(langCode);
    selectedLangRef.current = langCode;
    if (langCode.toLowerCase().startsWith('az') && Platform.OS !== 'web') {
      setSelectedVoiceId(elevenLabsVoices[0]?.id || '');
      setOpenMenu(null);
      return;
    }
    const best = pickBestVoiceForLang(allVoices, langCode);
    setSelectedVoiceId(best ? best.id : '');
    setOpenMenu(null);
  };

  const handleSelectVoice = (voiceId) => {
    setSelectedVoiceId(voiceId);
    setOpenMenu(null);
  };

  const pickPDF = async () => {
    try {
      const result = await DocumentPicker.getDocumentAsync({
        type: 'application/pdf',
        copyToCacheDirectory: true,
      });

      if (result.canceled || !result.assets?.length) return;
      const picked = result.assets[0];

      await stopSpeech();
      setFileName(picked.name || 'Selected PDF');
      setFileSizeLabel(formatFileSize(picked.size));
      setPdfUri(picked.uri);
      setWebViewError(null);
      setIsExtracting(true);
      setExtractedText('');
      setPdfMeta({ pageCount: 0, extractedPageCount: 0, warning: null });
      setActiveTab('pdf');

      let pdfBytes;
      if (Platform.OS === 'web') {
        const response = await fetch(picked.uri);
        pdfBytes = new Uint8Array(await response.arrayBuffer());
      } else {
        const localFile = new File(picked.uri);
        pdfBytes = await localFile.bytes();
      }

      const extraction = extractTextFromPdfBytes(pdfBytes);
      setExtractedText(extraction.text);
      setPdfMeta({
        pageCount: extraction.pageCount,
        extractedPageCount: extraction.extractedPageCount,
        warning: extraction.warning,
      });

      if (extraction.warning && !extraction.text) {
        Alert.alert('PDF Notice', extraction.warning);
      }
    } catch (err) {
      const message = err?.message || 'Unknown error while reading PDF.';
      setPdfMeta({
        pageCount: 0,
        extractedPageCount: 0,
        warning: `Failed to read PDF: ${message}`,
      });
      Alert.alert('Error', `Failed to read file: ${message}`);
    } finally {
      setIsExtracting(false);
    }
  };

  const speakChunkNative = (text, options) => {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        resolve(outcome);
      };

      try {
        Speech.speak(text, {
          ...options,
          onDone: () => finish('done'),
          onStopped: () => finish('stopped'),
          onError: (err) => finish({ status: 'error', message: err?.message }),
        });
      } catch (err) {
        finish({ status: 'error', message: err?.message });
      }
    });
  };

  const speakChunkWeb = (text, matchedNative, lang, rate) => {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        resolve(outcome);
      };

      try {
        const utterance = new SpeechSynthesisUtterance(text);
        if (matchedNative) {
          utterance.voice = matchedNative;
          utterance.lang = matchedNative.lang;
        } else if (lang) {
          utterance.lang = lang;
        }
        utterance.rate = rate;
        utterance.onend = () => finish({ status: 'done' });
        utterance.onerror = (event) =>
          finish({ status: 'error', error: event?.error || 'unknown' });

        window.currentUtterance = utterance;
        window.speechSynthesis.speak(utterance);
      } catch (err) {
        finish({ status: 'error', error: err?.message || 'speak-failed' });
      }
    });
  };

  const startSpeech = async () => {
    const cleanText = extractedText.trim();
    if (!cleanText) {
      Alert.alert(
        'Nothing to Read',
        'No text is available to read aloud. Pick a PDF with selectable text or enter text in the Extracted Text tab.'
      );
      return;
    }

    setOpenMenu(null);

    // Reading aloud is core playback, so iOS must use an audio session that
    // remains audible when the Ring/Silent switch is set to Silent.
    if (Platform.OS === 'ios') {
      try {
        await setAudioModeAsync({
          playsInSilentMode: true,
          shouldPlayInBackground: true,
          interruptionMode: 'duckOthers',
        });
      } catch (err) {
        Alert.alert(
          'Audio Setup Error',
          err?.message || 'Unable to prepare audio playback on this iPhone.'
        );
        return;
      }
    }

    const wasActive =
      speechStatus !== 'idle' ||
      (Platform.OS === 'web' &&
        typeof window !== 'undefined' &&
        'speechSynthesis' in window &&
        (window.speechSynthesis.speaking || window.speechSynthesis.pending)) ||
      (Platform.OS !== 'web' && (await Speech.isSpeakingAsync().catch(() => false)));

    if (wasActive) {
      await stopSpeech();
      // Give native/browser speech engine a moment to finish cancelling before queuing new speech
      await new Promise((resolve) => setTimeout(resolve, 80));
    } else {
      speechSessionRef.current += 1;
    }

    const sessionId = speechSessionRef.current;
    const isAzerbaijani =
      Platform.OS !== 'web' && selectedLang.toLowerCase().startsWith('az');
    const textToRead = cleanText;

    const platformMax =
      Number.isFinite(Speech.maxSpeechInputLength) &&
      Speech.maxSpeechInputLength > 0
        ? Speech.maxSpeechInputLength
        : 4000;
    const maxChunk = isAzerbaijani
      ? 1800
      : Platform.OS === 'web'
        ? 220
        : Math.min(1200, platformMax);
    const chunks = splitTextForSpeech(textToRead, maxChunk);
    if (!chunks.length) return;

    if (isAzerbaijani) {
      let apiKey;
      try {
        apiKey = await SecureStore.getItemAsync(ELEVENLABS_API_KEY_STORAGE);
      } catch (err) {
        Alert.alert('ElevenLabs unavailable', err?.message || 'Unable to read the saved API key.');
        return;
      }
      if (!apiKey) {
        Alert.alert(
          'Connect ElevenLabs',
          'Enter your ElevenLabs API key in Language & Voice to read Azerbaijani aloud.'
        );
        return;
      }
      if (!activeVoiceObj?.id) {
        Alert.alert(
          'Choose an Azerbaijani voice',
          'Connect your ElevenLabs account and load its Azerbaijani voices first.'
        );
        return;
      }

      setSpeechStatus('speaking');
      setSpeechProgress({ current: 1, total: chunks.length });

      for (let i = 0; i < chunks.length; i++) {
        if (speechSessionRef.current !== sessionId) return;
        setSpeechProgress({ current: i + 1, total: chunks.length });
        const controller = new AbortController();
        elevenLabsRequestRef.current = controller;

        try {
          const response = await fetch(
            `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(activeVoiceObj.id)}?output_format=mp3_44100_128&enable_logging=false`,
            {
              method: 'POST',
              headers: {
                'xi-api-key': apiKey,
                'Content-Type': 'application/json',
                Accept: 'audio/mpeg',
              },
              body: JSON.stringify({
                text: chunks[i],
                model_id: 'eleven_v3',
                language_code: 'az',
              }),
              signal: controller.signal,
            }
          );

          if (!response.ok) {
            const body = await response.json().catch(() => ({}));
            throw new Error(
              getElevenLabsErrorMessage(
                body,
                response.status,
                'ElevenLabs speech generation'
              )
            );
          }

          const audioBytes = new Uint8Array(await response.arrayBuffer());
          if (speechSessionRef.current !== sessionId) return;

          const audioFile = new File(
            Paths.cache,
            `elevenlabs-az-${sessionId}-${i}.mp3`
          );
          audioFile.create({ overwrite: true, intermediates: true });
          await audioFile.write(audioBytes);
          if (speechSessionRef.current !== sessionId) {
            audioFile.delete();
            return;
          }

          const player = createAudioPlayer(null);
          elevenLabsPlayerRef.current = player;
          const outcome = await new Promise((resolve) => {
            let settled = false;
            let started = false;
            let subscription;
            const timeout = setTimeout(
              () => finish({ status: 'error', message: 'Audio playback timed out.' }),
              120000
            );
            const finish = (result) => {
              if (settled) return;
              settled = true;
              clearTimeout(timeout);
              subscription?.remove();
              player.remove();
              audioFile.delete();
              if (elevenLabsPlayerRef.current === player) {
                elevenLabsPlayerRef.current = null;
              }
              if (elevenLabsPlaybackFinishRef.current === finish) {
                elevenLabsPlaybackFinishRef.current = null;
              }
              resolve(result);
            };

            subscription = player.addListener('playbackStatusUpdate', (status) => {
              if (status.error) {
                finish({ status: 'error', message: status.error });
                return;
              }
              if (status.isLoaded && !started) {
                started = true;
                player.setPlaybackRate(speed);
                player.play();
              }
              if (started && status.didJustFinish) finish({ status: 'done' });
            });
            elevenLabsPlaybackFinishRef.current = finish;
            player.replace(audioFile.uri);
          });

          if (outcome.status === 'stopped' || speechSessionRef.current !== sessionId) {
            return;
          }
          if (outcome.status === 'error') throw new Error(outcome.message);
        } catch (err) {
          if (speechSessionRef.current !== sessionId) return;
          const message =
            err?.message || 'Unable to generate Azerbaijani speech with ElevenLabs.';
          Alert.alert('Azerbaijani speech failed', message);
          break;
        } finally {
          if (elevenLabsRequestRef.current === controller) {
            elevenLabsRequestRef.current = null;
          }
        }
      }

      if (speechSessionRef.current === sessionId) {
        setSpeechStatus('idle');
        setSpeechProgress({ current: 0, total: 0 });
      }
      return;
    }

    if (Platform.OS === 'web') {
      if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
        Alert.alert('Unsupported', 'Text-to-speech is not supported in this browser.');
        return;
      }

      if (window.speechSynthesis.paused) {
        window.speechSynthesis.resume();
      }

      setSpeechStatus('speaking');
      setSpeechProgress({ current: 1, total: chunks.length });

      const nativeVoices = window.speechSynthesis.getVoices();
      let matchedNative = activeVoiceObj
        ? nativeVoices.find(
            (v) =>
              v.name === activeVoiceObj.name && v.lang === activeVoiceObj.lang
          ) || nativeVoices.find((v) => v.voiceURI === activeVoiceObj.id)
        : null;

      for (let i = 0; i < chunks.length; i++) {
        if (speechSessionRef.current !== sessionId) return;
        setSpeechProgress({ current: i + 1, total: chunks.length });

        let res = await speakChunkWeb(
          chunks[i],
          matchedNative,
          activeVoiceObj?.lang || selectedLang,
          speed
        );

        // Retry with browser default voice if the chosen voice failed
        if (
          res.status === 'error' &&
          res.error !== 'canceled' &&
          res.error !== 'interrupted' &&
          matchedNative &&
          speechSessionRef.current === sessionId
        ) {
          matchedNative = null;
          res = await speakChunkWeb(
            chunks[i],
            null,
            activeVoiceObj?.lang || selectedLang,
            speed
          );
        }

        if (
          speechSessionRef.current !== sessionId ||
          res.error === 'canceled' ||
          res.error === 'interrupted'
        ) {
          return;
        }
        if (res.status === 'error') {
          Alert.alert(
            'Speech Error',
            `Browser speech synthesis failed (${res.error}). Try selecting a different local voice.`
          );
          break;
        }
      }

      if (speechSessionRef.current === sessionId) {
        setSpeechStatus('idle');
        setSpeechProgress({ current: 0, total: 0 });
      }
      return;
    }

    setSpeechStatus('speaking');
    setSpeechProgress({ current: 1, total: chunks.length });

    const baseLanguage = activeVoiceObj
      ? activeVoiceObj.lang
      : selectedLang || undefined;
    let useExplicitVoice = Boolean(activeVoiceObj?.id);
    let useLanguage = Boolean(baseLanguage);

    for (let i = 0; i < chunks.length; i++) {
      if (speechSessionRef.current !== sessionId) return;
      setSpeechProgress({ current: i + 1, total: chunks.length });

      let outcome = await speakChunkNative(chunks[i], {
        voice: useExplicitVoice ? activeVoiceObj.id : undefined,
        language: useLanguage ? baseLanguage : undefined,
        rate: speed,
      });

      // Fallback without explicit voice identifier if device voice failed
      if (
        typeof outcome === 'object' &&
        outcome.status === 'error' &&
        useExplicitVoice &&
        speechSessionRef.current === sessionId
      ) {
        useExplicitVoice = false;
        outcome = await speakChunkNative(chunks[i], {
          language: useLanguage ? baseLanguage : undefined,
          rate: speed,
        });
      }

      // Second fallback using device default language/voice
      if (
        typeof outcome === 'object' &&
        outcome.status === 'error' &&
        useLanguage &&
        speechSessionRef.current === sessionId
      ) {
        useLanguage = false;
        outcome = await speakChunkNative(chunks[i], { rate: speed });
      }

      if (speechSessionRef.current !== sessionId || outcome === 'stopped') {
        return;
      }
      if (typeof outcome === 'object' && outcome.status === 'error') {
        Alert.alert(
          'Speech Error',
          outcome.message || 'Unable to speak text with the selected voice.'
        );
        break;
      }
    }

    if (speechSessionRef.current === sessionId) {
      setSpeechStatus('idle');
      setSpeechProgress({ current: 0, total: 0 });
    }
  };

  const togglePauseResume = async () => {
    if (speechStatus === 'idle') return;
    try {
      if (speechStatus === 'speaking') {
        if (Platform.OS === 'web' && typeof window !== 'undefined' && 'speechSynthesis' in window) {
          window.speechSynthesis.pause();
        } else if (selectedLang.toLowerCase().startsWith('az')) {
          elevenLabsPlayerRef.current?.pause();
        } else {
          await Speech.pause();
        }
        setSpeechStatus('paused');
      } else if (speechStatus === 'paused') {
        if (Platform.OS === 'web' && typeof window !== 'undefined' && 'speechSynthesis' in window) {
          window.speechSynthesis.resume();
        } else if (selectedLang.toLowerCase().startsWith('az')) {
          elevenLabsPlayerRef.current?.play();
        } else {
          await Speech.resume();
        }
        setSpeechStatus('speaking');
      }
    } catch {
      // Ignore pause/resume errors on unsupported platforms
    }
  };

  const changeSpeed = (delta) => {
    setSpeed((prev) =>
      Math.min(2.0, Math.max(0.5, Number((prev + delta).toFixed(1))))
    );
  };

  const isReadingActive = speechStatus === 'speaking' || speechStatus === 'paused';
  const hasReadableText = extractedText.trim().length > 0;
  const wordCount = hasReadableText
    ? extractedText.trim().split(/\s+/).length
    : 0;

  return (
    <SafeAreaView style={styles.container}>
      <StatusBar style="light" />
      <ScrollView
        contentContainerStyle={styles.scroll}
        keyboardShouldPersistTaps="handled"
      >
        <Text style={styles.title}>Presentation Reader</Text>
        <Text style={styles.subtitle}>
          Pick a PDF from Files to view on-device and listen aloud
        </Text>

        {/* PDF Picker & Status Card */}
        <View style={styles.card}>
          <Text style={styles.fileName} numberOfLines={1}>
            {fileName}
          </Text>
          {(fileSizeLabel || pdfMeta.pageCount > 0) && (
            <Text style={styles.metaText}>
              {[
                fileSizeLabel,
                pdfMeta.pageCount > 0
                  ? `${pdfMeta.pageCount} ${pdfMeta.pageCount === 1 ? 'page' : 'pages'}`
                  : '',
                wordCount > 0 ? `${wordCount.toLocaleString()} words` : '',
              ]
                .filter(Boolean)
                .join(' · ')}
            </Text>
          )}
          <TouchableOpacity
            style={styles.primaryBtn}
            onPress={pickPDF}
            disabled={isExtracting}
          >
            {isExtracting ? (
              <View style={styles.rowCenter}>
                <ActivityIndicator color="#fff" size="small" />
                <Text style={styles.btnText}>Reading PDF...</Text>
              </View>
            ) : (
              <Text style={styles.btnText}>
                {pdfUri ? 'Choose Another PDF' : 'Select PDF from Files'}
              </Text>
            )}
          </TouchableOpacity>
          {pdfMeta.warning && (
            <View style={styles.warningBox}>
              <Text style={styles.warningText}>{pdfMeta.warning}</Text>
            </View>
          )}
        </View>

        {/* Playback Controls */}
        <View style={styles.card}>
          <View style={styles.rowBetween}>
            <Text style={styles.label}>Speech Controls</Text>
            {isReadingActive && speechProgress.total > 0 && (
              <Text style={styles.progressBadge}>
                {speechStatus === 'paused' ? 'Paused · ' : ''}
                Part {speechProgress.current} of {speechProgress.total}
              </Text>
            )}
          </View>

          {hasReadableText && (
            <Text style={styles.hintText} numberOfLines={2}>
              Ready ({wordCount.toLocaleString()} words): {extractedText.trim()}
            </Text>
          )}

          <View style={styles.row}>
            {!isReadingActive ? (
              <TouchableOpacity
                style={[
                  styles.playBtn,
                  styles.flex1,
                  !hasReadableText && styles.disabledBtn,
                ]}
                onPress={startSpeech}
                disabled={!hasReadableText || isExtracting}
              >
                <Text style={styles.playBtnText}>▶ Read Aloud</Text>
              </TouchableOpacity>
            ) : (
              <>
                <TouchableOpacity
                  style={[styles.pauseBtn, styles.flex1]}
                  onPress={togglePauseResume}
                >
                  <Text style={styles.playBtnText}>
                    {speechStatus === 'paused' ? '▶ Resume' : '❚❚ Pause'}
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[styles.stopBtn, styles.flex1]}
                  onPress={stopSpeech}
                >
                  <Text style={styles.playBtnText}>■ Stop</Text>
                </TouchableOpacity>
              </>
            )}
          </View>

          <View style={styles.divider} />

          <Text style={styles.subLabel}>
            Reading Speed: {speed.toFixed(1)}x
          </Text>
          <View style={styles.row}>
            <TouchableOpacity
              style={styles.smallBtn}
              onPress={() => changeSpeed(-0.1)}
            >
              <Text style={styles.btnText}>- Slower</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.smallBtn}
              onPress={() => setSpeed(1.0)}
            >
              <Text style={styles.btnText}>1.0x</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.smallBtn}
              onPress={() => changeSpeed(0.1)}
            >
              <Text style={styles.btnText}>+ Faster</Text>
            </TouchableOpacity>
          </View>
        </View>

        {/* Language & Voice Card */}
        <View style={styles.card}>
          <View style={styles.rowBetween}>
            <Text style={styles.label}>
              Language & Voice ({languages.length} langs ·{' '}
              {allVoices.length + elevenLabsVoices.length}{' '}
              voices)
            </Text>
            <TouchableOpacity onPress={refreshVoices}>
              <Text style={styles.refreshLink}>↻ Refresh</Text>
            </TouchableOpacity>
          </View>

          {Platform.OS !== 'web' && (
            <View style={styles.elevenLabsSetup}>
              <Text style={styles.subLabel}>Azerbaijani AI voice · ElevenLabs</Text>
              <Text style={styles.hintText}>
                Connect your account once. The key is saved in this device’s
                secure storage; Azerbaijani text is sent to ElevenLabs for audio
                generation.
              </Text>
              {hasElevenLabsKey ? (
                <View style={styles.row}>
                  <TouchableOpacity
                    style={[styles.smallBtn, styles.flex1]}
                    onPress={refreshElevenLabsVoices}
                    disabled={isLoadingElevenLabs}
                  >
                    <Text style={styles.btnText}>
                      {isLoadingElevenLabs ? 'Loading…' : 'Reload AZ voices'}
                    </Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={[styles.smallBtn, styles.removeKeyBtn]}
                    onPress={removeElevenLabsKey}
                  >
                    <Text style={styles.btnText}>Remove key</Text>
                  </TouchableOpacity>
                </View>
              ) : (
                <>
                  <TextInput
                    style={styles.apiKeyInput}
                    value={elevenLabsKeyInput}
                    onChangeText={setElevenLabsKeyInput}
                    placeholder="Paste ElevenLabs API key"
                    placeholderTextColor="#777"
                    secureTextEntry
                    autoCapitalize="none"
                    autoCorrect={false}
                  />
                  <TouchableOpacity
                    style={[styles.smallBtn, isLoadingElevenLabs && styles.disabledBtn]}
                    onPress={saveElevenLabsKey}
                    disabled={isLoadingElevenLabs}
                  >
                    <Text style={styles.btnText}>
                      {isLoadingElevenLabs ? 'Connecting…' : 'Connect ElevenLabs'}
                    </Text>
                  </TouchableOpacity>
                </>
              )}
            </View>
          )}

          {languages.length === 0 ? (
            <Text style={styles.hintText}>
              Loading device voices... If none appear, tap Refresh or check iOS
              Settings → Accessibility → Spoken Content → Voices.
            </Text>
          ) : (
            <>
              <View style={styles.dropdownGroup}>
              <View>
                <Text style={styles.subLabel}>Language</Text>
                <TouchableOpacity
                  style={styles.dropdownBtn}
                  onPress={() =>
                    setOpenMenu(openMenu === 'lang' ? null : 'lang')
                  }
                >
                  <Text style={styles.dropdownText} numberOfLines={1}>
                    {selectedLang
                      ? formatLangLabel(selectedLang)
                      : 'Choose a language'}
                  </Text>
                  <Text style={styles.chevron}>
                    {openMenu === 'lang' ? '▲' : '▼'}
                  </Text>
                </TouchableOpacity>

                {openMenu === 'lang' && (
                  <ScrollView style={styles.dropdownList} nestedScrollEnabled>
                    {languages.map((lang) => {
                      const active = lang === selectedLang;
                      return (
                        <TouchableOpacity
                          key={lang}
                          style={[
                            styles.dropdownItem,
                            active && styles.dropdownItemActive,
                          ]}
                          onPress={() => handleSelectLanguage(lang)}
                        >
                          <Text style={styles.dropdownItemText} numberOfLines={1}>
                            {active ? '● ' : ''}
                            {formatLangLabel(lang)}
                          </Text>
                        </TouchableOpacity>
                      );
                    })}
                  </ScrollView>
                )}
              </View>

              <View>
                <Text style={styles.subLabel}>Voice</Text>
                <TouchableOpacity
                  style={styles.dropdownBtn}
                  onPress={() =>
                    setOpenMenu(openMenu === 'voice' ? null : 'voice')
                  }
                >
                  <Text style={styles.dropdownText} numberOfLines={1}>
                    {activeVoiceObj ? activeVoiceObj.name : 'Choose a voice'}
                  </Text>
                  <Text style={styles.chevron}>
                    {openMenu === 'voice' ? '▲' : '▼'}
                  </Text>
                </TouchableOpacity>

                {openMenu === 'voice' && (
                  <ScrollView style={styles.dropdownList} nestedScrollEnabled>
                    {voicesForSelectedLang.map((v) => {
                      const active = activeVoiceObj && v.id === activeVoiceObj.id;
                      return (
                        <TouchableOpacity
                          key={v.id}
                          style={[
                            styles.dropdownItem,
                            active && styles.dropdownItemActive,
                          ]}
                          onPress={() => handleSelectVoice(v.id)}
                        >
                          <Text style={styles.dropdownItemText} numberOfLines={1}>
                            {active ? '● ' : ''}
                            {v.name}
                          </Text>
                        </TouchableOpacity>
                      );
                    })}
                  </ScrollView>
                )}
              </View>
              </View>
              {selectedLang.toLowerCase().startsWith('az') &&
                !elevenLabsVoices.length && (
                  <Text style={styles.hintText}>
                    Connect ElevenLabs above to load native Azerbaijani AI voices.
                  </Text>
                )}
            </>
          )}
        </View>

        {/* PDF Preview & Extracted Text Tabs */}
        <View style={styles.card}>
          <View style={styles.rowBetween}>
            <View style={styles.tabBar}>
              <TouchableOpacity
                style={[
                  styles.tabBtn,
                  activeTab === 'pdf' && styles.tabBtnActive,
                ]}
                onPress={() => setActiveTab('pdf')}
              >
                <Text
                  style={[
                    styles.tabText,
                    activeTab === 'pdf' && styles.tabTextActive,
                  ]}
                >
                  PDF Preview
                </Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[
                  styles.tabBtn,
                  activeTab === 'text' && styles.tabBtnActive,
                ]}
                onPress={() => setActiveTab('text')}
              >
                <Text
                  style={[
                    styles.tabText,
                    activeTab === 'text' && styles.tabTextActive,
                  ]}
                >
                  Extracted Text
                </Text>
              </TouchableOpacity>
            </View>

            {activeTab === 'pdf' && pdfUri && (
              <TouchableOpacity
                onPress={() => setIsExpandedPreview((prev) => !prev)}
              >
                <Text style={styles.refreshLink}>
                  {isExpandedPreview ? 'Compact' : 'Expand'}
                </Text>
              </TouchableOpacity>
            )}
          </View>

          {activeTab === 'pdf' ? (
            pdfUri ? (
              webViewError ? (
                <View style={styles.emptyPreview}>
                  <Text style={styles.warningText}>
                    Preview unavailable: {webViewError}
                  </Text>
                </View>
              ) : (
                <View
                  style={[
                    styles.webViewContainer,
                    isExpandedPreview && styles.webViewContainerExpanded,
                  ]}
                >
                  {Platform.OS === 'web' ? (
                    React.createElement('iframe', {
                      src: pdfUri,
                      title: fileName,
                      style: {
                        width: '100%',
                        height: '100%',
                        border: 'none',
                        borderRadius: 10,
                        backgroundColor: '#fff',
                      },
                    })
                  ) : (
                    <WebView
                      key={pdfUri}
                      source={{ uri: pdfUri }}
                      allowingReadAccessToURL={readAccessUri}
                      originWhitelist={['*']}
                      style={styles.pdfWebView}
                      startInLoadingState
                      nestedScrollEnabled
                      renderLoading={() => (
                        <View style={styles.webViewLoading}>
                          <ActivityIndicator color="#0a84ff" size="small" />
                          <Text style={styles.hintText}>
                            Rendering PDF on-device...
                          </Text>
                        </View>
                      )}
                      onError={(syntheticEvent) => {
                        setWebViewError(
                          syntheticEvent.nativeEvent?.description ||
                            'Unable to display PDF.'
                        );
                      }}
                    />
                  )}
                </View>
              )
            ) : (
              <View style={styles.emptyPreview}>
                <Text style={styles.hintText}>
                  Select a PDF file above to view it here on-device.
                </Text>
              </View>
            )
          ) : (
            <View style={styles.textSection}>
              <Text style={styles.subLabel}>
                {extractedText.length.toLocaleString()} characters (editable)
              </Text>
              <TextInput
                style={styles.textArea}
                multiline
                value={extractedText}
                onChangeText={setExtractedText}
                placeholder="Extracted PDF text will appear here. You can also edit or paste text manually..."
                placeholderTextColor="#666"
              />
            </View>
          )}
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#111' },
  scroll: { padding: 20, gap: 16, paddingBottom: 36 },
  title: { fontSize: 28, fontWeight: 'bold', color: '#fff' },
  subtitle: { fontSize: 15, color: '#aaa', marginBottom: 4 },
  card: { backgroundColor: '#1c1c1e', borderRadius: 16, padding: 16, gap: 12 },
  fileName: {
    color: '#fff',
    fontSize: 16,
    fontWeight: '600',
    textAlign: 'center',
  },
  metaText: { color: '#8e8e93', fontSize: 13, textAlign: 'center' },
  label: { color: '#e5e5ea', fontSize: 14, fontWeight: '600' },
  subLabel: {
    color: '#98989d',
    fontSize: 12,
    fontWeight: '600',
    marginBottom: 4,
  },
  row: { flexDirection: 'row', gap: 10, justifyContent: 'space-between' },
  rowBetween: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 8,
  },
  rowCenter: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  flex1: { flex: 1 },
  divider: { height: 1, backgroundColor: '#2c2c2e', marginVertical: 2 },
  refreshLink: { color: '#0a84ff', fontSize: 14, fontWeight: '600' },
  progressBadge: { color: '#30d158', fontSize: 12, fontWeight: '600' },
  hintText: { color: '#aaa', fontSize: 13, lineHeight: 18 },
  elevenLabsSetup: {
    backgroundColor: '#252527',
    borderRadius: 12,
    padding: 12,
    gap: 8,
  },
  apiKeyInput: {
    backgroundColor: '#1c1c1e',
    color: '#fff',
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#3a3a3c',
    paddingHorizontal: 12,
    paddingVertical: 11,
    fontSize: 14,
  },
  removeKeyBtn: { flex: 0.8, backgroundColor: '#8e3030' },
  warningBox: {
    backgroundColor: '#2c2210',
    borderColor: '#ff9f0a',
    borderWidth: 1,
    borderRadius: 10,
    padding: 10,
  },
  warningText: { color: '#ffd60a', fontSize: 13, lineHeight: 18 },
  dropdownGroup: { gap: 10 },
  dropdownBtn: {
    backgroundColor: '#2c2c2e',
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  dropdownText: { color: '#fff', fontSize: 14, fontWeight: '500', flex: 1 },
  chevron: { color: '#aaa', fontSize: 12 },
  dropdownList: {
    maxHeight: 200,
    backgroundColor: '#252527',
    borderRadius: 10,
    marginTop: 6,
    borderWidth: 1,
    borderColor: '#3a3a3c',
  },
  dropdownItem: {
    paddingHorizontal: 14,
    paddingVertical: 11,
    borderBottomWidth: 1,
    borderBottomColor: '#323234',
  },
  dropdownItemActive: { backgroundColor: '#0a84ff' },
  dropdownItemText: { color: '#fff', fontSize: 14 },
  primaryBtn: {
    backgroundColor: '#0a84ff',
    padding: 15,
    borderRadius: 12,
    alignItems: 'center',
  },
  smallBtn: {
    flex: 1,
    backgroundColor: '#2c2c2e',
    padding: 12,
    borderRadius: 10,
    alignItems: 'center',
  },
  playBtn: {
    backgroundColor: '#30d158',
    padding: 16,
    borderRadius: 12,
    alignItems: 'center',
  },
  pauseBtn: {
    backgroundColor: '#ff9f0a',
    padding: 16,
    borderRadius: 12,
    alignItems: 'center',
  },
  stopBtn: {
    backgroundColor: '#ff453a',
    padding: 16,
    borderRadius: 12,
    alignItems: 'center',
  },
  disabledBtn: { opacity: 0.35 },
  btnText: { color: '#fff', fontSize: 15, fontWeight: '600' },
  playBtnText: { color: '#fff', fontSize: 17, fontWeight: 'bold' },
  tabBar: {
    flexDirection: 'row',
    backgroundColor: '#2c2c2e',
    borderRadius: 10,
    padding: 3,
    gap: 4,
  },
  tabBtn: {
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 8,
  },
  tabBtnActive: { backgroundColor: '#0a84ff' },
  tabText: { color: '#aaa', fontSize: 13, fontWeight: '600' },
  tabTextActive: { color: '#fff' },
  webViewContainer: {
    height: 400,
    borderRadius: 12,
    overflow: 'hidden',
    backgroundColor: '#fff',
  },
  webViewContainerExpanded: { height: 600 },
  pdfWebView: { flex: 1, backgroundColor: '#fff' },
  webViewLoading: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#1c1c1e',
    gap: 8,
  },
  emptyPreview: {
    height: 140,
    borderRadius: 12,
    backgroundColor: '#252527',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20,
  },
  textSection: { gap: 6 },
  textArea: {
    backgroundColor: '#2c2c2e',
    color: '#fff',
    borderRadius: 10,
    padding: 12,
    height: 260,
    textAlignVertical: 'top',
    fontSize: 15,
    lineHeight: 21,
  },
});
