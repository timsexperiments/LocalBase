#include <cassert>
#include <string>

#include "removed_samplers.h"

int main() {
    using nlohmann::json;
    std::string error;
    const auto refused = [&](const json& request) {
        error.clear();
        return localbase_refuses_sampling(request, error);
    };
    for (const char* key : {"sample_params", "high_noise_sample_params"}) {
        assert(refused(json{{key, {{"scheduler", "bong_tangent"}}}}));
        assert(error == "the bong_tangent scheduler is not in this build of sd-server");
        assert(refused(json{{key, {{"scheduler", "discrete"}, {"sample_method", "euler_a_cfg_pp"}}}}));
        assert(error == "the euler_a_cfg_pp sampler is not in this build of sd-server");
        assert(refused(json{{key, {{"sample_method", "euler_cfg_pp"}}}}));
        assert(!refused(json{{key, {{"scheduler", "discrete"}, {"sample_method", "euler_a"}}}}));
        assert(!refused(json{{key, "bong_tangent"}}));
    }
    assert(refused(json{{"scheduler", "bong_tangent"}}));
    assert(refused(json{{"scheduler", "Beta"}}));
    assert(error == "the beta scheduler is not in this build of sd-server");
    for (const char* name : {"res 2s", "k_res_2s", "euler_cfg_pp", "k_euler_cfg_pp", "euler_a_cfg_pp", "K_Euler_A_CFG_PP"}) {
        assert(refused(json{{"sampler_name", name}}));
    }
    assert(!refused(json{{"scheduler", "Automatic"}, {"sampler_name", "Res Multistep"}, {"prompt", "bong_tangent"}}));
    assert(!refused(json{{"scheduler", nullptr}, {"sampler_name", 3}}));
    assert(!refused(json::array()));
    assert(localbase_refuses_sampling(std::string(R"({"sample_params":{"sample_method":"euler_cfg_pp"}})"), error));
    assert(!localbase_refuses_sampling(std::string(), error));
    assert(!localbase_refuses_sampling(std::string("not json"), error));
}
