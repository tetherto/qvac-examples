# Why your next AI app should run on the device

Speaker notes for a two-minute talk to app developers.

## Reason 1: privacy and offline use
When the language model runs on the phone or the laptop, the prompts, the documents and the answers stay on that device. Nothing is sent to a server, so there is no third party to trust with user data and no data processing agreement to sign for the inference itself. The app also keeps working without a network: on a plane, in a basement, in a hospital with no Wi-Fi.

## Reason 2: latency
A cloud model adds a network round trip and a queue before the first word. On the device the first token comes from local compute, so short answers feel instant. Speed depends on the chip: newer phones and laptops generate tens of tokens per second with small models.

## Reason 3: cost
With a cloud API, every request is billed, so the bill grows with every user. On the device, the user's own chip does the work, and the marginal cost of one more user is close to zero for the developer.

## The honest limit: memory and battery
Model size is set by the number of parameters and the bits per parameter. A 7 billion parameter model stored at 16 bits takes about 14 GB. Quantized to 4 bits, it takes about 4 GB. That is why models of 1 to 4 billion parameters are the ones that run well on phones, while the largest models still need a server. Long generation also uses battery and warms the device, so on-device apps keep answers short and load the model only when needed.

## When the cloud still wins
The largest frontier models, very long documents and heavy multi-step tasks still run better in a data center. A good design uses the device by default and the cloud only when the task needs it.
