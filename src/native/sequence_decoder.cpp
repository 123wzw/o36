#include <napi.h>
#include <string>
#include <vector>
#include <fstream>
#include <sstream>
#include <unordered_map>
#include <algorithm>
#include <cstdint>
#include <atomic>
#include <thread>
#include <functional>
#include <memory>
#include <cstring>

struct Variant {
    std::string position;
    std::string ref_base;
    std::string alt_base;
    std::string quality;
    std::string filter;
};

struct StreamDecodeResult {
    std::string header;
    uint64_t total_bases = 0;
    uint64_t gc_count = 0;
    uint64_t at_count = 0;
    uint64_t n_count = 0;
    uint64_t base_a = 0;
    uint64_t base_t = 0;
    uint64_t base_g = 0;
    uint64_t base_c = 0;
    uint64_t base_n = 0;
    std::unordered_map<uint32_t, uint64_t> codon_counts;
    std::vector<Variant> variants;
    double gc_content = 0.0;
    uint64_t file_offset = 0;
};

struct StreamState {
    std::atomic<bool> cancelled{false};
    uint64_t chunk_size = 64 * 1024;
    uint64_t records_per_callback = 10;
};

static uint32_t encodeCodon(char b1, char b2, char b3) {
    auto encode = [](char b) -> uint32_t {
        switch (b) {
            case 'A': case 'a': return 0;
            case 'T': case 't': return 1;
            case 'G': case 'g': return 2;
            case 'C': case 'c': return 3;
            default: return 4;
        }
    };
    return (encode(b1) << 10) | (encode(b2) << 5) | encode(b3);
}

static std::string decodeCodon(uint32_t code) {
    const char* bases = "ATGCN";
    std::string result;
    result += bases[(code >> 10) & 0x1F];
    result += bases[(code >> 5) & 0x1F];
    result += bases[code & 0x1F];
    return result;
}

static char complementBase(char base) {
    switch (base) {
        case 'A': case 'a': return 'T';
        case 'T': case 't': return 'A';
        case 'G': case 'g': return 'C';
        case 'C': case 'c': return 'G';
        default: return 'N';
    }
}

static std::string reverseComplement(const std::string& seq) {
    std::string result;
    result.reserve(seq.size());
    for (auto it = seq.rbegin(); it != seq.rend(); ++it) {
        result.push_back(complementBase(*it));
    }
    return result;
}

static void inline countBase(char b, StreamDecodeResult& r, uint64_t& codon_buffer, int& codon_pos) {
    char ub = std::toupper(b);
    switch (ub) {
        case 'A': r.base_a++; r.at_count++; break;
        case 'T': r.base_t++; r.at_count++; break;
        case 'G': r.base_g++; r.gc_count++; break;
        case 'C': r.base_c++; r.gc_count++; break;
        default:  r.base_n++; r.n_count++; break;
    }
    r.total_bases++;

    if (codon_pos < 3) {
        codon_buffer = (codon_buffer << 8) | static_cast<uint8_t>(b);
        codon_pos++;
        if (codon_pos == 3) {
            char b1 = static_cast<char>((codon_buffer >> 16) & 0xFF);
            char b2 = static_cast<char>((codon_buffer >> 8) & 0xFF);
            char b3 = static_cast<char>(codon_buffer & 0xFF);
            uint32_t codon_key = encodeCodon(b1, b2, b3);
            r.codon_counts[codon_key]++;
            codon_pos = 0;
            codon_buffer = 0;
        }
    }
}

static Napi::Value BuildRecordObject(Napi::Env env, const StreamDecodeResult& r) {
    Napi::Object obj = Napi::Object::New(env);
    obj.Set("header", Napi::String::New(env, r.header));
    obj.Set("sequenceLength", Napi::Number::New(env, static_cast<double>(r.total_bases)));
    obj.Set("gcContent", Napi::Number::New(env, r.gc_content));
    obj.Set("gcCount", Napi::Number::New(env, static_cast<double>(r.gc_count)));
    obj.Set("atCount", Napi::Number::New(env, static_cast<double>(r.at_count)));
    obj.Set("nCount", Napi::Number::New(env, static_cast<double>(r.n_count)));

    Napi::Object baseComp = Napi::Object::New(env);
    baseComp.Set("A", Napi::Number::New(env, static_cast<double>(r.base_a)));
    baseComp.Set("T", Napi::Number::New(env, static_cast<double>(r.base_t)));
    baseComp.Set("G", Napi::Number::New(env, static_cast<double>(r.base_g)));
    baseComp.Set("C", Napi::Number::New(env, static_cast<double>(r.base_c)));
    baseComp.Set("N", Napi::Number::New(env, static_cast<double>(r.base_n)));
    obj.Set("baseComposition", baseComp);

    Napi::Array codonKeys = Napi::Array::New(env, r.codon_counts.size());
    Napi::Array codonValues = Napi::Array::New(env, r.codon_counts.size());
    uint32_t idx = 0;
    for (const auto& [codon_key, count] : r.codon_counts) {
        codonKeys.Set(idx, Napi::String::New(env, decodeCodon(codon_key)));
        codonValues.Set(idx, Napi::Number::New(env, static_cast<double>(count)));
        idx++;
    }
    Napi::Object codonObj = Napi::Object::New(env);
    codonObj.Set("keys", codonKeys);
    codonObj.Set("values", codonValues);
    obj.Set("codonUsage", codonObj);

    return obj;
}

static Napi::Value DecodeFastaStream(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    if (info.Length() < 2 || !info[0].IsString() || !info[1].IsFunction()) {
        Napi::TypeError::New(env, "Expected (filePath: string, callback: Function, options?: Object)").ThrowAsJavaScriptException();
        return env.Null();
    }

    std::string filePath = info[0].As<Napi::String>().Utf8Value();
    Napi::Function callback = info[1].As<Napi::Function>();

    uint64_t recordsPerCallback = 10;
    uint64_t chunkSize = 64 * 1024;

    if (info.Length() >= 3 && info[2].IsObject()) {
        Napi::Object opts = info[2].As<Napi::Object>();
        if (opts.Has("recordsPerCallback") && opts.Get("recordsPerCallback").IsNumber()) {
            recordsPerCallback = static_cast<uint64_t>(opts.Get("recordsPerCallback").As<Napi::Number>().DoubleValue());
        }
        if (opts.Has("chunkSize") && opts.Get("chunkSize").IsNumber()) {
            chunkSize = static_cast<uint64_t>(opts.Get("chunkSize").As<Napi::Number>().DoubleValue());
        }
    }

    auto state = std::make_shared<StreamState>();
    state->records_per_callback = recordsPerCallback;
    state->chunk_size = chunkSize;

    auto tsfn = Napi::ThreadSafeFunction::New(
        env, callback, "fasta-stream-callback", 0, 1,
        [state](Napi::Env) {
            state->cancelled.store(true);
        }
    );

    std::thread worker([tsfn, filePath, state]() {
        std::ifstream file(filePath, std::ios::binary);
        if (!file.is_open()) {
            auto errorCb = [](Napi::Env env, Napi::Function jsCallback) {
                Napi::Error err = Napi::Error::New(env, "Cannot open file");
                jsCallback.Call({ err.Value(), env.Null(), env.Null() });
            };
            tsfn.BlockingCall(errorCb);
            tsfn.Release();
            return;
        }

        file.seekg(0, std::ios::end);
        uint64_t fileSize = static_cast<uint64_t>(file.tellg());
        file.seekg(0, std::ios::beg);

        std::vector<char> buffer(state->chunk_size);
        StreamDecodeResult current;
        bool inRecord = false;
        uint64_t processedRecords = 0;
        uint64_t totalBytesRead = 0;
        std::string pendingLine;
        uint64_t codon_buffer = 0;
        int codon_pos = 0;
        std::vector<StreamDecodeResult> batch;
        batch.reserve(state->records_per_callback);

        while (!state->cancelled.load() && file) {
            file.read(buffer.data(), static_cast<std::streamsize>(state->chunk_size));
            uint64_t bytesRead = static_cast<uint64_t>(file.gcount());
            totalBytesRead += bytesRead;

            if (bytesRead == 0) break;

            uint64_t lineStart = 0;
            for (uint64_t i = 0; i < bytesRead; i++) {
                if (buffer[i] == '\n' || buffer[i] == '\r') {
                    std::string line;
                    if (!pendingLine.empty()) {
                        line = std::move(pendingLine);
                        pendingLine.clear();
                        line.append(buffer.data() + lineStart, i - lineStart);
                    } else {
                        line.assign(buffer.data() + lineStart, i - lineStart);
                    }
                    lineStart = i + 1;

                    if (line.empty()) continue;

                    if (line[0] == '>' || line[0] == ';') {
                        if (inRecord) {
                            if (current.total_bases > 0) {
                                current.gc_content = static_cast<double>(current.gc_count) / current.total_bases * 100.0;
                            }
                            batch.push_back(std::move(current));
                            processedRecords++;

                            if (batch.size() >= state->records_per_callback) {
                                std::vector<StreamDecodeResult> localBatch = std::move(batch);
                                batch.clear();
                                double progress = fileSize > 0 ? static_cast<double>(totalBytesRead) / fileSize * 100.0 : 0;

                                auto progressCb = [localBatch, progress, processedRecords](Napi::Env env, Napi::Function jsCallback) mutable {
                                    Napi::Array arr = Napi::Array::New(env, localBatch.size());
                                    for (size_t i = 0; i < localBatch.size(); i++) {
                                        arr.Set(static_cast<uint32_t>(i), BuildRecordObject(env, localBatch[i]));
                                    }
                                    Napi::Object prog = Napi::Object::New(env);
                                    prog.Set("percent", Napi::Number::New(env, progress));
                                    prog.Set("recordsProcessed", Napi::Number::New(env, static_cast<double>(processedRecords)));
                                    prog.Set("done", Napi::Boolean::New(env, false));
                                    jsCallback.Call({ env.Null(), arr, prog });
                                };
                                tsfn.BlockingCall(progressCb);
                            }
                        }

                        current = StreamDecodeResult();
                        current.header = line.substr(1);
                        codon_buffer = 0;
                        codon_pos = 0;
                        inRecord = true;
                    } else if (inRecord) {
                        for (char ch : line) {
                            if (ch == ' ' || ch == '\t') continue;
                            countBase(ch, current, codon_buffer, codon_pos);
                        }
                    }

                    if (state->cancelled.load()) break;
                }
            }

            if (lineStart < bytesRead) {
                pendingLine.assign(buffer.data() + lineStart, bytesRead - lineStart);
            }

            if (state->cancelled.load()) break;
        }

        if (!state->cancelled.load() && inRecord && current.total_bases > 0) {
            if (current.total_bases > 0) {
                current.gc_content = static_cast<double>(current.gc_count) / current.total_bases * 100.0;
            }
            batch.push_back(std::move(current));
            processedRecords++;
        }

        if (!batch.empty() && !state->cancelled.load()) {
            double progress = 100.0;
            auto finalCb = [batch, progress, processedRecords](Napi::Env env, Napi::Function jsCallback) mutable {
                Napi::Array arr = Napi::Array::New(env, batch.size());
                for (size_t i = 0; i < batch.size(); i++) {
                    arr.Set(static_cast<uint32_t>(i), BuildRecordObject(env, batch[i]));
                }
                Napi::Object prog = Napi::Object::New(env);
                prog.Set("percent", Napi::Number::New(env, progress));
                prog.Set("recordsProcessed", Napi::Number::New(env, static_cast<double>(processedRecords)));
                prog.Set("done", Napi::Boolean::New(env, true));
                jsCallback.Call({ env.Null(), arr, prog });
            };
            tsfn.BlockingCall(finalCb);
        } else if (!state->cancelled.load()) {
            auto doneCb = [processedRecords](Napi::Env env, Napi::Function jsCallback) {
                Napi::Object prog = Napi::Object::New(env);
                prog.Set("percent", Napi::Number::New(env, 100.0));
                prog.Set("recordsProcessed", Napi::Number::New(env, static_cast<double>(processedRecords)));
                prog.Set("done", Napi::Boolean::New(env, true));
                jsCallback.Call({ env.Null(), Napi::Array::New(env, 0), prog });
            };
            tsfn.BlockingCall(doneCb);
        } else if (state->cancelled.load()) {
            auto cancelCb = [](Napi::Env env, Napi::Function jsCallback) {
                Napi::Error err = Napi::Error::New(env, "Cancelled");
                jsCallback.Call({ err.Value(), env.Null(), env.Null() });
            };
            tsfn.BlockingCall(cancelCb);
        }

        file.close();
        tsfn.Release();
    });

    worker.detach();

    Napi::Object cancelObj = Napi::Object::New(env);
    auto cancelFn = [state](const Napi::CallbackInfo& info) {
        state->cancelled.store(true);
        return info.Env().Undefined();
    };
    cancelObj.Set("cancel", Napi::Function::New(env, cancelFn));
    return cancelObj;
}

static std::vector<Variant> detectVariants(const std::string& ref, const std::string& alt) {
    std::vector<Variant> variants;
    size_t minLen = std::min(ref.size(), alt.size());
    for (size_t i = 0; i < minLen; i++) {
        if (std::toupper(ref[i]) != std::toupper(alt[i])) {
            Variant v;
            v.position = std::to_string(i + 1);
            v.ref_base = std::string(1, std::toupper(ref[i]));
            v.alt_base = std::string(1, std::toupper(alt[i]));
            v.quality = ".";
            v.filter = "PASS";
            variants.push_back(v);
        }
    }
    if (ref.size() != alt.size()) {
        size_t pos = minLen + 1;
        Variant v;
        v.position = std::to_string(pos);
        v.ref_base = minLen < ref.size() ? ref.substr(minLen) : "-";
        v.alt_base = minLen < alt.size() ? alt.substr(minLen) : "-";
        v.quality = ".";
        v.filter = "INDEL";
        variants.push_back(v);
    }
    return variants;
}

static Napi::Value DecodeFasta(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    if (info.Length() < 1 || !info[0].IsString()) {
        Napi::TypeError::New(env, "String argument expected (file path)").ThrowAsJavaScriptException();
        return env.Null();
    }

    std::string filePath = info[0].As<Napi::String>().Utf8Value();
    std::ifstream file(filePath, std::ios::binary);
    if (!file.is_open()) {
        Napi::Error::New(env, "Cannot open file: " + filePath).ThrowAsJavaScriptException();
        return env.Null();
    }

    file.seekg(0, std::ios::end);
    uint64_t fileSize = static_cast<uint64_t>(file.tellg());
    file.seekg(0, std::ios::beg);

    const uint64_t MAX_IN_MEMORY_SIZE = 500 * 1024 * 1024;
    if (fileSize > MAX_IN_MEMORY_SIZE) {
        Napi::Error::New(env, "File too large for in-memory decoding. Use decodeFastaStream() for streaming processing.").ThrowAsJavaScriptException();
        return env.Null();
    }

    std::vector<StreamDecodeResult> records;
    StreamDecodeResult current;
    bool inRecord = false;
    std::string line;
    uint64_t codon_buffer = 0;
    int codon_pos = 0;

    while (std::getline(file, line)) {
        if (line.empty()) continue;
        if (line[0] == '>' || line[0] == ';') {
            if (inRecord) {
                if (current.total_bases > 0) {
                    current.gc_content = static_cast<double>(current.gc_count) / current.total_bases * 100.0;
                }
                records.push_back(std::move(current));
            }
            current = StreamDecodeResult();
            current.header = line.substr(1);
            codon_buffer = 0;
            codon_pos = 0;
            inRecord = true;
        } else if (inRecord) {
            for (char ch : line) {
                if (ch == ' ' || ch == '\t' || ch == '\r') continue;
                countBase(ch, current, codon_buffer, codon_pos);
            }
        }
    }
    if (inRecord) {
        if (current.total_bases > 0) {
            current.gc_content = static_cast<double>(current.gc_count) / current.total_bases * 100.0;
        }
        records.push_back(std::move(current));
    }
    file.close();

    Napi::Array resultArray = Napi::Array::New(env, records.size());
    for (size_t r = 0; r < records.size(); r++) {
        resultArray.Set(static_cast<uint32_t>(r), BuildRecordObject(env, records[r]));
    }
    return resultArray;
}

static Napi::Value CompareSequences(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    if (info.Length() < 2 || !info[0].IsString() || !info[1].IsString()) {
        Napi::TypeError::New(env, "Two string arguments expected (ref, alt)").ThrowAsJavaScriptException();
        return env.Null();
    }

    std::string ref = info[0].As<Napi::String>().Utf8Value();
    std::string alt = info[1].As<Napi::String>().Utf8Value();
    auto variants = detectVariants(ref, alt);

    Napi::Array varArray = Napi::Array::New(env, variants.size());
    for (size_t i = 0; i < variants.size(); i++) {
        Napi::Object v = Napi::Object::New(env);
        v.Set("position", Napi::String::New(env, variants[i].position));
        v.Set("ref", Napi::String::New(env, variants[i].ref_base));
        v.Set("alt", Napi::String::New(env, variants[i].alt_base));
        v.Set("quality", Napi::String::New(env, variants[i].quality));
        v.Set("filter", Napi::String::New(env, variants[i].filter));
        varArray.Set(static_cast<uint32_t>(i), v);
    }
    return varArray;
}

static Napi::Value ReverseComplement(const Napi::CallbackInfo& info) {
    Napi::Env env = info.Env();
    if (info.Length() < 1 || !info[0].IsString()) {
        Napi::TypeError::New(env, "String argument expected").ThrowAsJavaScriptException();
        return env.Null();
    }
    std::string seq = info[0].As<Napi::String>().Utf8Value();
    return Napi::String::New(env, reverseComplement(seq));
}

static Napi::Object Init(Napi::Env env, Napi::Object exports) {
    exports.Set("decodeFasta", Napi::Function::New(env, DecodeFasta));
    exports.Set("decodeFastaStream", Napi::Function::New(env, DecodeFastaStream));
    exports.Set("compareSequences", Napi::Function::New(env, CompareSequences));
    exports.Set("reverseComplement", Napi::Function::New(env, ReverseComplement));
    return exports;
}

NODE_API_MODULE(sequence_decoder, Init)
