#include <cassert>
#include <string>

#include "removed_scheduler.h"

int main() {
    using nlohmann::json;
    std::string error;
    const auto refused = [&](const json& request) {
        error.clear();
        return localbase_refuses_scheduler(request, error);
    };
    for (const char* key : {"sample_params", "high_noise_sample_params"}) {
        assert(refused(json{{key, {{"scheduler", "bong_tangent"}}}}));
        assert(error.find("bong_tangent") != std::string::npos);
        assert(!refused(json{{key, {{"scheduler", "discrete"}}}}));
        assert(!refused(json{{key, "bong_tangent"}}));
    }
    assert(refused(json{{"scheduler", "bong_tangent"}}));
    assert(!refused(json{{"scheduler", "Automatic"}, {"prompt", "bong_tangent"}}));
    assert(!refused(json{{"scheduler", nullptr}}));
    assert(!refused(json::array()));
    assert(localbase_refuses_scheduler(std::string(R"({"sample_params":{"scheduler":"bong_tangent"}})"), error));
    assert(!localbase_refuses_scheduler(std::string(), error));
    assert(!localbase_refuses_scheduler(std::string("not json"), error));
}
